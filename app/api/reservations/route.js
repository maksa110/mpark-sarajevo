import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { nanoid } from "nanoid";
import {
  COOKIE,
  getAuthConfigError,
  getSessionSecret,
  parseSessionToken,
} from "@/lib/auth";
import {
  buildAffiliateSnapshot,
  getAffiliatePartnerByPromoCode,
  normalizePromoCode,
} from "@/lib/affiliate";
import {
  createReservationIfCapacityAvailable,
  listReservations,
} from "@/lib/db";
import { checkReservationCapacity } from "@/lib/parking-capacity";
import { computePriceQuote } from "@/lib/pricing";
import { BOOKING_STATUS } from "@/lib/reservation-record";
import {
  sendGuestReservationConfirmation,
  sendReservationEmailNotification,
} from "@/lib/send-reservation-email";
import { waitUntil } from "@vercel/functions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Vercel Hobby default je 10s; povećaj u dashboardu ili ostavi default. */
export const maxDuration = 30;

const MIN_RESERVATION_MS = 2 * 24 * 60 * 60 * 1000;

function validateDates(arrivalDate, arrivalTime, departureDate, departureTime) {
  if (!arrivalDate || !departureDate) return "Datumi su obavezni.";
  if (!arrivalTime || !departureTime)
    return "Vrijeme dolaska i odlaska su obavezni.";
  const a = new Date(`${arrivalDate}T${arrivalTime}`);
  const d = new Date(`${departureDate}T${departureTime}`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(d.getTime()))
    return "Neispravni datumi ili vremena.";
  const nowParts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Sarajevo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date())
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, value])
  );
  const nowSarajevo = `${nowParts.year}-${nowParts.month}-${nowParts.day}T${nowParts.hour}:${nowParts.minute}`;
  if (`${arrivalDate}T${arrivalTime}` < nowSarajevo) return "ARRIVAL_PAST";
  if (d <= a) return "Datum i vrijeme odlaska mora biti nakon dolaska.";
  if (d.getTime() - a.getTime() < MIN_RESERVATION_MS) {
    return "MINIMUM_RESERVATION_DURATION";
  }
  return null;
}

function parseLeaveKey(raw) {
  if (raw === true || raw === false) return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return undefined;
}

function getGuestEmailLocale(request) {
  try {
    const pathname = new URL(request.headers.get("referer") || "").pathname;
    const locale = pathname.split("/").filter(Boolean)[0];
    return ["bs", "en", "de"].includes(locale) ? locale : "bs";
  } catch {
    return "bs";
  }
}

export async function POST(request) {
  try {
    return await postReservation(request);
  } catch (e) {
    console.error("POST /api/reservations (uncaught):", e);
    return NextResponse.json(
      {
        error: "Greška servera. Ako traje, provjerite Vercel env (Blob) i function logove.",
      },
      { status: 500 }
    );
  }
}

async function postReservation(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Neispravan JSON." }, { status: 400 });
  }

  const {
    name,
    phone,
    email,
    arrivalDate,
    arrivalTime,
    departureDate,
    departureTime,
    leaveKey: leaveKeyRaw,
    promoCode,
    affiliateRef,
  } = body || {};

  const leaveKey = parseLeaveKey(leaveKeyRaw);
  if (leaveKey === undefined) {
    return NextResponse.json(
      { errorCode: "LEAVE_KEY_REQUIRED", error: "Odaberite opciju ostavljanja ključa." },
      { status: 400 }
    );
  }

  if (!name?.trim() || !phone?.trim()) {
    return NextResponse.json(
      { error: "Ime i telefon su obavezni." },
      { status: 400 }
    );
  }

  const emailTrimmed =
    email != null && String(email).trim() ? String(email).trim() : "";
  if (!emailTrimmed) {
    return NextResponse.json(
      {
        errorCode: "EMAIL_REQUIRED",
        error: "Email je obavezan.",
      },
      { status: 400 }
    );
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTrimmed)) {
    return NextResponse.json(
      {
        errorCode: "EMAIL_INVALID",
        error: "Neispravan email.",
      },
      { status: 400 }
    );
  }

  const dateErr = validateDates(
    arrivalDate,
    arrivalTime,
    departureDate,
    departureTime
  );
  if (dateErr === "ARRIVAL_PAST") {
    return NextResponse.json(
      {
        errorCode: "ARRIVAL_PAST",
        error: "Datum i vrijeme dolaska ne mogu biti u prošlosti.",
      },
      { status: 400 }
    );
  }
  if (dateErr === "MINIMUM_RESERVATION_DURATION") {
    return NextResponse.json(
      {
        errorCode: "MINIMUM_RESERVATION_DURATION",
        error: "Minimalno trajanje rezervacije je 2 dana.",
      },
      { status: 400 }
    );
  }
  if (dateErr) return NextResponse.json({ error: dateErr }, { status: 400 });

  const id = nanoid();
  const createdAt = new Date().toISOString();
  const quote = computePriceQuote(
    String(arrivalDate).slice(0, 10),
    String(arrivalTime).slice(0, 5),
    String(departureDate).slice(0, 10),
    String(departureTime).slice(0, 5)
  );
  const normalizedPromoCode = normalizePromoCode(promoCode);
  if (normalizedPromoCode && !getAffiliatePartnerByPromoCode(normalizedPromoCode)) {
    return NextResponse.json(
      {
        errorCode: "PROMO_CODE_INVALID",
        error: "Promo kod nije važeći.",
      },
      { status: 400 }
    );
  }

  const affiliateSnapshot = buildAffiliateSnapshot({
    originalAmount: quote?.total || 0,
    affiliateRef,
    promoCode: normalizedPromoCode,
    bookingStatus: BOOKING_STATUS.CONFIRMED,
  });

  const reservation = {
    id,
    name: String(name).trim(),
    phone: String(phone).trim(),
    email: emailTrimmed,
    arrivalDate: String(arrivalDate).slice(0, 10),
    arrivalTime: String(arrivalTime).slice(0, 5),
    departureDate: String(departureDate).slice(0, 10),
    departureTime: String(departureTime).slice(0, 5),
    leaveKey,
    createdAt,
    quotedDays: quote?.days || 0,
    reviewEmailSent: false,
    ...affiliateSnapshot,
  };

  let existingRows;
  try {
    existingRows = await listReservations({ search: "" });
  } catch (e) {
    console.error("listReservations (capacity check):", e);
    if (e?.code === "VERCEL_BLOB_REQUIRED" || e?.message === "VERCEL_BLOB_REQUIRED") {
      return NextResponse.json(
        {
          error:
            "Pohrana nije postavljena. U Vercel: Storage → kreiraj Blob za ovaj projekat, zatim Redeploy (env BLOB_READ_WRITE_TOKEN).",
        },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: "Provjera kapaciteta nije uspjela." }, { status: 500 });
  }

  const cap = checkReservationCapacity(existingRows, reservation);
  if (!cap.ok) {
    return NextResponse.json({ errorCode: cap.code }, { status: 409 });
  }

  let inserted;
  try {
    inserted = await createReservationIfCapacityAvailable(reservation);
  } catch (e) {
    console.error("insertReservation failed:", e);
    if (e?.code === "VERCEL_BLOB_REQUIRED" || e?.message === "VERCEL_BLOB_REQUIRED") {
      return NextResponse.json(
        {
          error:
            "Pohrana nije postavljena. U Vercel: Storage → kreiraj Blob za ovaj projekat, zatim Redeploy (env BLOB_READ_WRITE_TOKEN).",
        },
        { status: 503 }
      );
    }
    return NextResponse.json(
      {
        error:
          "Nije moguće spremiti rezervaciju. Provjeri da je u Vercel projektu povezan Blob (Storage) i uradi Redeploy.",
      },
      { status: 500 }
    );
  }
  if (!inserted?.ok) {
    return NextResponse.json(
      { errorCode: inserted?.code || "CAPACITY_WITH_KEY" },
      { status: 409 }
    );
  }

  waitUntil(sendReservationEmailNotification(reservation));
  waitUntil(
    sendGuestReservationConfirmation(reservation, {
      locale: getGuestEmailLocale(request),
    })
  );

  return NextResponse.json(reservation, { status: 201 });
}

export async function GET(request) {
  const mis = getAuthConfigError();
  if (mis) {
    return NextResponse.json(
      { error: "Server nije spreman: provjerite environment varijable (ADMIN_)." },
      { status: 503 }
    );
  }
  const cookieStore = await cookies();
  const token = cookieStore.get(COOKIE)?.value;
  if (!parseSessionToken(token, getSessionSecret())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const search = url.searchParams.get("search") || "";
  let rows;
  try {
    rows = await listReservations({ search });
  } catch (e) {
    if (e?.code === "VERCEL_BLOB_REQUIRED" || e?.message === "VERCEL_BLOB_REQUIRED") {
      return NextResponse.json(
        { error: "Pohrana nije postavljena (Vercel Blob)." },
        { status: 503 }
      );
    }
    throw e;
  }
  return NextResponse.json(rows);
}
