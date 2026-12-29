// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { describe, expect, it } from "vitest";
import { readImages } from "./AccessDialog";
import { dayOf, endOfDay } from "./dates";
import { askedImages, readImagesSearch } from "./search";

describe("the address of the Images page", () => {
  it("keeps what it understands", () => {
    expect(readImagesSearch({ search: "team", sort: "size", page: 3, image: "team/site" })).toEqual({
      search: "team",
      sort: "size",
      page: 3,
      image: "team/site",
    });
  });

  it("leaves out what is the same as nothing", () => {
    expect(readImagesSearch({ search: "", sort: "pushed", page: 1 })).toEqual({});
  });

  it("reads a name made of digits, which the router gives as a number", () => {
    expect(readImagesSearch({ search: 1234, image: 1234 })).toEqual({ search: "1234", image: "1234" });
  });

  it.each([
    { sort: "colour" },
    { page: 0 },
    { page: -2 },
    { page: 1.5 },
    { page: 41 },
    { page: "x" },
    { image: "../../etc" },
    { image: "Team/Site" },
    { image: "team/site:1.2.0" },
    { image: { name: "team/site" } },
  ])("drops %j", (raw) => {
    expect(readImagesSearch(raw)).toEqual({});
  });

  it("asks for the last sent first, from the first page, unless told otherwise", () => {
    expect(askedImages({})).toEqual({ search: "", sort: "pushed", page: 1 });
  });
});

describe("the end of an access", () => {
  it("is the last second of the day, where the reader is", () => {
    const end = new Date(endOfDay("2027-03-29"));
    expect([end.getFullYear(), end.getMonth() + 1, end.getDate()]).toEqual([2027, 3, 29]);
    expect([end.getHours(), end.getMinutes(), end.getSeconds()]).toEqual([23, 59, 59]);
  });

  it("goes back to the day it was picked from", () => {
    for (const day of ["2027-01-01", "2027-03-28", "2027-10-31", "2028-02-29"]) {
      expect(dayOf(endOfDay(day))).toBe(day);
    }
  });
});

describe("the images typed for an access", () => {
  it("takes one a line, or with spaces and commas between them, once each", () => {
    expect(readImages(" team/site\n\nteam/worker, team/*  team/site ", [])).toEqual([
      "team/site",
      "team/worker",
      "team/*",
    ]);
  });

  it("drops the address of the registry from the front of a name, and only there", () => {
    const addresses = ["registry.example.com", "images.example.com"];
    expect(
      readImages(
        "registry.example.com/team/site images.example.com/* copy/registry.example.com/x",
        addresses,
      ),
    ).toEqual(["team/site", "*", "copy/registry.example.com/x"]);
  });

  it("leaves the address of another registry in place, to be refused with the rest of its name", () => {
    expect(readImages("other.example.com:5000/team/site", ["registry.example.com"])).toEqual([
      "other.example.com:5000/team/site",
    ]);
  });
});
