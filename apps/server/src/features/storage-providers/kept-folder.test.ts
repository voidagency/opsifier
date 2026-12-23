import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalBackend } from "./backends/local";
import { goesWithContainer, mountPoints } from "./kept-folder";

const DATA = "/var/lib/opsifier";

/** What the kernel says in the panel's container, with another disk mounted among its backups. */
const IN_CONTAINER = `745 641 0:85 / / rw,relatime master:201 - overlay overlay rw,lowerdir=/l1,upperdir=/u,workdir=/w
746 745 0:88 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw
747 745 0:89 / /dev rw,nosuid - tmpfs tmpfs rw,size=65536k,mode=755
755 745 254:1 /var/lib/docker/containers/f0/hosts /etc/hosts rw,relatime - ext4 /dev/vda1 rw
756 745 254:1 /var/lib/opsifier /var/lib/opsifier rw,relatime - ext4 /dev/vda1 rw
757 756 8:16 / /var/lib/opsifier/backups/other\\040disk rw,relatime - ext4 /dev/sdb rw
758 745 0:24 /docker.sock /run/docker.sock rw,nosuid,nodev - tmpfs tmpfs rw,mode=755
`;

describe("a folder of the server to keep backups in", () => {
  it("is one the server gave the panel's container", () => {
    const mounts = mountPoints(IN_CONTAINER);
    expect(mounts).toContain("/var/lib/opsifier/backups/other disk");
    for (const kept of [`${DATA}/backups`, `${DATA}/backups/weekly`, `${DATA}/backups/other disk/panel`]) {
      expect(goesWithContainer(kept, DATA, mounts), kept).toBe(false);
    }
    for (const lost of [
      "/srv/backups",
      "/var/backups/opsifier",
      "/mnt/disk",
      `${DATA}-backups`,
      "/var/lib",
    ]) {
      expect(goesWithContainer(lost, DATA, mounts), lost).toBe(true);
    }
  });

  it("is any folder where the panel runs in no container", () => {
    expect(goesWithContainer("/srv/backups", DATA, [])).toBe(false);
    expect(goesWithContainer("/srv/backups", DATA, ["/", "/proc", "/boot"])).toBe(false);
  });

  describe("when it turns out not to be", () => {
    let root: string;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "opsifier-kept-"));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("takes nothing more, and still gives what it has", async () => {
      await new LocalBackend(root).upload(import.meta.filename, "shop/one.sql");
      const lost = new LocalBackend(root, "It would be lost.");
      await expect(lost.upload(import.meta.filename, "shop/two.sql")).rejects.toThrow("It would be lost.");
      await expect(lost.check()).rejects.toThrow("It would be lost.");
      expect(await lost.stat("shop/one.sql")).not.toBeNull();
      expect(await lost.stat("shop/two.sql")).toBeNull();
    });
  });
});
