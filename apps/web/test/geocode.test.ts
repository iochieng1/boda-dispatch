import { describe, expect, it, vi } from "vitest";

import {
  GeocoderUnavailableError,
  parsePhotonResponse,
  photonLabel,
  searchAddress,
} from "../src/lib/geocode";

const feature = (
  properties: Record<string, string>,
  coordinates: unknown = [36.8032811, -1.2622233],
) => ({ properties, geometry: { type: "Point", coordinates } });

const sarit = feature({
  name: "KCB Sarit Centre",
  street: "Pio Gama Pinto Road",
  locality: "Parklands location",
  city: "Nairobi",
  countrycode: "KE",
});

const respond = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () =>
    Response.json(body, {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

describe("photonLabel", () => {
  it("joins name, street, area and city", () => {
    expect(
      photonLabel({
        name: "KCB Sarit Centre",
        housenumber: "12",
        street: "Pio Gama Pinto Road",
        locality: "Parklands",
        city: "Nairobi",
      }),
    ).toBe("KCB Sarit Centre, 12 Pio Gama Pinto Road, Parklands, Nairobi");
  });

  it("drops blanks and repeats", () => {
    expect(
      photonLabel({ name: "Nairobi", district: "", city: "Nairobi" }),
    ).toBe("Nairobi");
  });
});

describe("parsePhotonResponse", () => {
  it("returns labels and coordinates rounded to 6 places", () => {
    expect(parsePhotonResponse({ features: [sarit] })).toEqual([
      {
        label:
          "KCB Sarit Centre, Pio Gama Pinto Road, Parklands location, Nairobi",
        lat: -1.262223,
        lng: 36.803281,
      },
    ]);
  });

  it("skips results outside Kenya, without coordinates or repeated", () => {
    expect(
      parsePhotonResponse({
        features: [
          sarit,
          sarit,
          feature({ name: "Kampala Road", countrycode: "UG" }),
          feature({ name: "Nowhere", countrycode: "KE" }, []),
          feature({ name: "Bad", countrycode: "KE" }, ["36.8", "-1.2"]),
          feature({ name: "Off the globe", countrycode: "KE" }, [200, 1]),
        ],
      }),
    ).toHaveLength(1);
    expect(parsePhotonResponse({})).toEqual([]);
  });

  it("keeps two places with the same name at different spots", () => {
    const shell = { name: "Shell", street: "Ngong Road", countrycode: "KE" };
    const results = parsePhotonResponse({
      features: [feature(shell, [36.78, -1.3]), feature(shell, [36.76, -1.31])],
    });
    expect(results.map((r) => r.lng)).toEqual([36.78, 36.76]);
  });
});

describe("searchAddress", () => {
  it("asks for matches in Kenya, biased to Nairobi", async () => {
    const fetchImpl = respond({ features: [sarit] });

    const results = await searchAddress("  Sarit Centre ", {
      fetchImpl,
      baseUrl: "https://geo.example/api/",
    });

    expect(results).toHaveLength(1);
    const url = new URL(String(fetchImpl.mock.calls[0]![0]));
    expect(url.origin + url.pathname).toBe("https://geo.example/api/");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      q: "Sarit Centre",
      lat: "-1.2864",
      lon: "36.8172",
      bbox: "33.9,-4.8,41.95,5.1",
    });
  });

  it("does not search for very short queries", async () => {
    const fetchImpl = respond({ features: [sarit] });
    expect(await searchAddress(" ab ", { fetchImpl })).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports the geocoder as unavailable on an error status", async () => {
    await expect(
      searchAddress("Westlands", { fetchImpl: respond({}, 503) }),
    ).rejects.toBeInstanceOf(GeocoderUnavailableError);
  });

  it("reports the geocoder as unavailable when it can't be reached", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(
      searchAddress("Westlands", { fetchImpl }),
    ).rejects.toBeInstanceOf(GeocoderUnavailableError);
  });

  it("lets an aborted search reject with the abort, not as unavailable", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    });
    await expect(
      searchAddress("Westlands", { fetchImpl, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
