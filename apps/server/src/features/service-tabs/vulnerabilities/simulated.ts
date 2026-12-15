/**
 * What the fake driver shows instead of a scan: a report in Trivy's own format, so it goes through
 * the same reader. The identifiers are not real advisories, the scan is marked simulated, and the
 * findings only depend on the image's name, so a demonstration looks the same every time.
 */

interface Sample {
  id: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";
  pkg: string;
  installed: string;
  fixed?: string;
  title: string;
  score?: number;
}

const SYSTEM: readonly Sample[] = [
  {
    id: "DEMO-2026-0001",
    severity: "CRITICAL",
    pkg: "libexpat1",
    installed: "2.5.0-1",
    fixed: "2.5.0-1+deb12u2",
    title: "Example finding: a crafted document overflows the parser's buffer",
    score: 9.1,
  },
  {
    id: "DEMO-2026-0002",
    severity: "HIGH",
    pkg: "libssl3",
    installed: "3.0.15-1~deb12u1",
    fixed: "3.0.17-1~deb12u2",
    title: "Example finding: a malformed certificate makes the server stop answering",
    score: 7.5,
  },
  {
    id: "DEMO-2026-0003",
    severity: "MEDIUM",
    pkg: "libc6",
    installed: "2.36-9+deb12u9",
    title: "Example finding: an overlong locale name reads past a buffer",
    score: 5.3,
  },
  {
    id: "DEMO-2026-0004",
    severity: "LOW",
    pkg: "login",
    installed: "1:4.13+dfsg1-1",
    title: "Example finding: a race when a password changes",
    score: 3.3,
  },
];

const LIBRARIES: readonly Sample[] = [
  {
    id: "DEMO-2026-0005",
    severity: "HIGH",
    pkg: "example-parser",
    installed: "1.4.2",
    fixed: "1.4.3",
    title: "Example finding: a deeply nested input exhausts memory",
    score: 7.5,
  },
  {
    id: "DEMO-2026-0006",
    severity: "MEDIUM",
    pkg: "example-router",
    installed: "0.9.0",
    fixed: "0.9.7",
    title: "Example finding: a path with encoded dots escapes the public folder",
    score: 6.1,
  },
  {
    id: "DEMO-2026-0007",
    severity: "UNKNOWN",
    pkg: "example-cookies",
    installed: "2.0.1",
    title: "Example finding: not rated yet",
  },
];

/** A small, stable number from the image's name. */
function seedOf(text: string): number {
  let hash = 0;
  for (const char of text) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return hash;
}

const asVulnerability = (sample: Sample, path?: string) => ({
  VulnerabilityID: sample.id,
  PkgName: sample.pkg,
  ...(path === undefined ? {} : { PkgPath: path }),
  InstalledVersion: sample.installed,
  ...(sample.fixed === undefined ? {} : { FixedVersion: sample.fixed }),
  Status: sample.fixed === undefined ? "affected" : "fixed",
  Severity: sample.severity,
  Title: sample.title,
  ...(sample.score === undefined ? {} : { CVSS: { nvd: { V3Score: sample.score } } }),
});

export function simulatedReport(image: string, version: string): string {
  const seed = seedOf(image);
  // Each image keeps some of the samples, never none.
  const system = SYSTEM.filter((_, index) => index === 0 || ((seed >> index) & 1) === 1);
  const libraries = LIBRARIES.filter((_, index) => ((seed >> (index + 4)) & 1) === 1);
  return JSON.stringify({
    SchemaVersion: 2,
    Trivy: { Version: version },
    ArtifactName: image,
    ArtifactType: "container_image",
    Metadata: { OS: { Family: "debian", Name: "12.8" } },
    Results: [
      {
        Target: `${image} (debian 12.8)`,
        Class: "os-pkgs",
        Type: "debian",
        Vulnerabilities: system.map((sample) => asVulnerability(sample)),
      },
      ...(libraries.length === 0
        ? []
        : [
            {
              Target: "app/package-lock.json",
              Class: "lang-pkgs",
              Type: "npm",
              Vulnerabilities: libraries.map((sample) =>
                asVulnerability(sample, `app/node_modules/${sample.pkg}/package.json`),
              ),
            },
          ]),
    ],
  });
}
