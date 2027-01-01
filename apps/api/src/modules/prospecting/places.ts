import { BadGatewayException } from "@nestjs/common";

/**
 * Google Places API (New), called with the business's own key (developers.google.com/maps/documentation/places/web-service).
 *
 * Google's Places policies allow only the place ID to be stored. Everything else returned here is shown
 * live and never written to the database or logs. Google bills each request by the most expensive field
 * in the field mask, so each call asks only for what its screen shows.
 */
const BASE = "https://places.googleapis.com/v1";
const TIMEOUT_MS = 8000;

/** What a search result row shows. */
const SEARCH_FIELDS = ["places.id", "places.displayName", "places.formattedAddress", "places.primaryTypeDisplayName", "places.googleMapsUri", "places.businessStatus", "places.rating", "places.userRatingCount", "places.websiteUri", "nextPageToken"];
/** A prospect in a list: enough to recognise it. */
const SUMMARY_FIELDS = ["id", "displayName", "formattedAddress", "primaryTypeDisplayName", "googleMapsUri", "businessStatus"];
/** An opened prospect: contact details too. */
const DETAIL_FIELDS = [...SUMMARY_FIELDS, "nationalPhoneNumber", "internationalPhoneNumber", "websiteUri", "rating", "userRatingCount", "addressComponents"];

export type Place = {
  placeId: string; name: string; address: string | null; category: string | null; mapsUrl: string | null;
  closed: boolean; rating: number | null; ratingCount: number | null; website: string | null;
  phone?: string | null; internationalPhone?: string | null; city?: string | null;
};

type Transport = (url: string, init: RequestInit) => Promise<Response>;
let transport: Transport = (url, init) => fetch(url, init);
/** Tests replace Google with a fake. */
export function setPlacesTransport(fake: Transport | null) { transport = fake ?? ((url, init) => fetch(url, init)); }

/** A place ID as Google issues them. Checked before it goes into a URL or the database. */
export const PLACE_ID = /^[A-Za-z0-9_-]{10,300}$/;

export type PlacesFailure = "KEY_REJECTED" | "QUOTA" | "NOT_FOUND" | "UNAVAILABLE";
export class PlacesError extends Error {
  constructor(readonly reason: PlacesFailure) { super(reason); }
}
/** The stable API error for a failed Google call. Google's own message is not passed on. */
export function placesHttpError(reason: PlacesFailure) {
  const message = reason === "KEY_REJECTED" ? "Google rejected the Maps key: check it is valid, has Places API (New) enabled and billing set up"
    : reason === "QUOTA" ? "The Google Maps key has reached its quota: try again later or raise it in Google Cloud"
    : reason === "NOT_FOUND" ? "Google Maps no longer has this place"
    : "Google Maps did not respond: try again shortly";
  return new BadGatewayException({ code: "MAPS_REQUEST_FAILED", reason, message });
}

async function call(key: string, path: string, fields: string[], body?: object): Promise<any> {
  let response: Response;
  try {
    response = await transport(`${BASE}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": fields.join(","), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new PlacesError("UNAVAILABLE");
  }
  if (response.ok) return response.json();
  // 400 INVALID_ARGUMENT is also how Google answers an invalid key; 403 a key without the API or billing.
  if (response.status === 429) throw new PlacesError("QUOTA");
  if (response.status === 404) throw new PlacesError("NOT_FOUND");
  if (response.status === 400 || response.status === 401 || response.status === 403) throw new PlacesError("KEY_REJECTED");
  throw new PlacesError("UNAVAILABLE");
}

const text = (v: unknown, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const httpUrl = (v: unknown) => { const s = text(v, 2000); return s && /^https?:\/\//i.test(s) ? s : null; };

function toPlace(raw: any): Place | null {
  const placeId = text(raw?.id, 300);
  if (!placeId || !PLACE_ID.test(placeId)) return null;
  const city = Array.isArray(raw.addressComponents) ? raw.addressComponents.find((c: any) => Array.isArray(c?.types) && c.types.includes("locality")) : undefined;
  return {
    placeId, name: text(raw.displayName?.text, 200) ?? "Unnamed place", address: text(raw.formattedAddress), category: text(raw.primaryTypeDisplayName?.text, 120),
    mapsUrl: httpUrl(raw.googleMapsUri), closed: raw.businessStatus === "CLOSED_PERMANENTLY" || raw.businessStatus === "CLOSED_TEMPORARILY",
    rating: num(raw.rating), ratingCount: num(raw.userRatingCount), website: httpUrl(raw.websiteUri),
    ...("nationalPhoneNumber" in raw || "internationalPhoneNumber" in raw || "addressComponents" in raw
      ? { phone: text(raw.nationalPhoneNumber, 40), internationalPhone: text(raw.internationalPhoneNumber, 40), city: text(city?.longText, 100) } : {}),
  };
}

/** Text Search: "dentists in Chennai". Up to 20 results a page. */
export async function searchPlaces(key: string, query: string, pageToken?: string) {
  const data = await call(key, "/places:searchText", SEARCH_FIELDS, { textQuery: query, pageSize: 20, languageCode: "en", ...(pageToken ? { pageToken } : {}) });
  const places = (Array.isArray(data?.places) ? data.places : []).map(toPlace).filter((p: Place | null): p is Place => Boolean(p));
  return { places: places as Place[], nextPageToken: text(data?.nextPageToken, 2000) };
}

/** One place, live. `full` adds phone numbers, website and rating. */
export async function getPlace(key: string, placeId: string, full: boolean) {
  if (!PLACE_ID.test(placeId)) throw new PlacesError("NOT_FOUND");
  const place = toPlace(await call(key, `/places/${encodeURIComponent(placeId)}`, full ? DETAIL_FIELDS : SUMMARY_FIELDS));
  if (!place) throw new PlacesError("NOT_FOUND");
  return place;
}

/** Checks a key with the cheapest possible request (IDs only). */
export async function checkKey(key: string) {
  await call(key, "/places:searchText", ["places.id"], { textQuery: "post office", pageSize: 1 });
}
