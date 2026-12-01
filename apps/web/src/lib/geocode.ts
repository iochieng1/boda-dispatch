/**
 * Address search for the new-job form, backed by Photon
 * (https://photon.komoot.io), an OpenStreetMap geocoder built for
 * search-as-you-type. Nominatim's usage policy forbids autocomplete, so it is
 * not used here. Point NEXT_PUBLIC_GEOCODER_URL at a self-hosted Photon for
 * production volume.
 */

export const DEFAULT_GEOCODER_URL = "https://photon.komoot.io/api/";

/** Results are biased towards central Nairobi... */
const NAIROBI = { lat: -1.2864, lng: 36.8172 };
/** ...and limited to Kenya (minLon, minLat, maxLon, maxLat). */
const KENYA_BBOX = "33.9,-4.8,41.95,5.1";

/** Shortest query worth sending. */
export const MIN_QUERY_LENGTH = 3;

export type GeocodeResult = {
  /** Human-readable address, used as the job's address. */
  label: string;
  lat: number;
  lng: number;
};

type PhotonProperties = {
  name?: string;
  housenumber?: string;
  street?: string;
  locality?: string;
  district?: string;
  city?: string;
  county?: string;
  state?: string;
  countrycode?: string;
};

type PhotonResponse = {
  features?: {
    properties?: PhotonProperties;
    geometry?: { type?: string; coordinates?: unknown };
  }[];
};

/** "KCB Sarit Centre, Pio Gama Pinto Road, Parklands, Nairobi". */
export const photonLabel = (p: PhotonProperties): string => {
  const street = [p.housenumber, p.street].filter(Boolean).join(" ");
  const parts = [p.name, street, p.locality ?? p.district, p.city ?? p.county];
  const seen = new Set<string>();
  return parts
    .filter((part): part is string => !!part?.trim())
    .filter((part) => {
      const key = part.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(", ");
};

/** The database keeps 6 decimal places (~11 cm). */
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Turns a Photon response into results, skipping anything unusable. */
export const parsePhotonResponse = (body: PhotonResponse): GeocodeResult[] => {
  const results: GeocodeResult[] = [];
  const seen = new Set<string>();
  for (const feature of body.features ?? []) {
    const props = feature.properties ?? {};
    const coords = feature.geometry?.coordinates;
    if (props.countrycode && props.countrycode !== "KE") continue;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const [lng, lat] = coords;
    if (typeof lat !== "number" || typeof lng !== "number") continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;

    const label = photonLabel(props);
    if (!label) continue;
    // Same name at a different spot (another branch) is a different match.
    const result = { label, lat: round6(lat), lng: round6(lng) };
    const key = `${label}|${result.lat}|${result.lng}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(result);
  }
  return results;
};

export class GeocoderUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Address search is unavailable", { cause });
    this.name = "GeocoderUnavailableError";
  }
}

/**
 * Searches for addresses matching `query`. Throws GeocoderUnavailableError
 * when the geocoder can't be reached or answers with an error, and rethrows
 * an AbortError so a superseded search can be ignored.
 */
export const searchAddress = async (
  query: string,
  {
    signal,
    limit = 6,
    baseUrl = process.env.NEXT_PUBLIC_GEOCODER_URL || DEFAULT_GEOCODER_URL,
    fetchImpl = fetch,
  }: {
    signal?: AbortSignal;
    limit?: number;
    baseUrl?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<GeocodeResult[]> => {
  const q = query.trim();
  if (q.length < MIN_QUERY_LENGTH) return [];

  const url = new URL(baseUrl);
  url.searchParams.set("q", q);
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("lang", "en");
  url.searchParams.set("lat", String(NAIROBI.lat));
  url.searchParams.set("lon", String(NAIROBI.lng));
  url.searchParams.set("bbox", KENYA_BBOX);

  let res: Response;
  try {
    res = await fetchImpl(url, { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new GeocoderUnavailableError(err);
  }
  if (!res.ok) throw new GeocoderUnavailableError(`HTTP ${res.status}`);

  try {
    return parsePhotonResponse((await res.json()) as PhotonResponse);
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new GeocoderUnavailableError(err);
  }
};
