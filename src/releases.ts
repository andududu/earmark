import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { EARMARK_DIR } from "./config.js";
import { REPOSITORY } from "./client-version.js";
import { VERSION } from "./version.js";
import { findBin } from "./bin.js";
export const MAX_RELEASE_BYTES = 64 * 1024 * 1024;
export type ReleaseManifest = {
    version: string;
    commit: string;
    format: "git-bundle";
    sha256: string;
    size_bytes: number;
    artifact_path: string;
    requirements: {
        node_minimum: number;
        platforms: string[];
        architectures: string[];
        package_manager: string;
    };
};
export class SupportedRelease {
    private release: ReleaseManifest | null = null;
    private building: Promise<ReleaseManifest> | null = null;
    private readonly gitBinary = findBin("git");
    constructor(private repository = REPOSITORY, private directory = path.join(EARMARK_DIR, "releases"), private version = VERSION) { }
    manifest(): Promise<ReleaseManifest> {
        if (this.release)
            return Promise.resolve(this.release);
        return this.building ??= this.build().finally(() => { this.building = null; });
    }
    private async build(): Promise<ReleaseManifest> {
        const revision = /^\d+\.\d+\.\d+\+([a-f0-9]{7,40})$/.exec(this.version)?.[1];
        if (!revision)
            throw new Error("This hub has no committed supported release.");
        const binary = this.gitBinary;
        if (!binary)
            throw new Error("Git is unavailable.");
        const git = async (...args: string[]) => (await promisify(execFile)(binary, ["-C", this.repository, ...args], { encoding: "utf8", timeout: 15000 })).stdout.trim();
        const commit = await git("rev-parse", "--verify", `${revision}^{commit}`);
        if (!/^[a-f0-9]{40}$/.test(commit))
            throw new Error("Supported release commit is unavailable.");
        const sourceVersion = JSON.parse(await git("show", `${commit}:package.json`)).version;
        if (this.version.split("+")[0] !== sourceVersion)
            throw new Error("Supported release version does not match its committed source.");
        await fsp.mkdir(this.directory, { recursive: true, mode: 0o700 });
        const temporary = path.join(this.directory, `building-${randomUUID()}.bundle`);
        const temporaryManifest = path.join(this.directory, `building-${randomUUID()}.json`);
        const ref = `refs/earmark/releases/${commit}`;
        await git("update-ref", ref, commit);
        try {
            await git("bundle", "create", temporary, ref);
            const size = (await fsp.stat(temporary)).size;
            if (!size || size > MAX_RELEASE_BYTES)
                throw new Error("Supported release exceeds the download limit.");
            const digest = createHash("sha256");
            let read = 0;
            for await (const chunk of fs.createReadStream(temporary)) {
                read += chunk.length;
                if (read > MAX_RELEASE_BYTES)
                    throw new Error("Supported release exceeds the download limit.");
                digest.update(chunk);
            }
            if (read !== size)
                throw new Error("Supported release changed while hashing.");
            const hash = digest.digest("hex");
            await fsp.chmod(temporary, 0o600);
            const file = path.join(this.directory, `${hash}.bundle`);
            try {
                await fsp.stat(file);
                await fsp.rm(temporary);
            }
            catch (error: any) {
                if (error.code !== "ENOENT")
                    throw error;
                await fsp.rename(temporary, file);
            }
            const manifest: ReleaseManifest = { version: this.version, commit, format: "git-bundle", sha256: hash, size_bytes: size,
                artifact_path: `/api/v1/ledger/releases/${hash}/bundle`,
                requirements: { node_minimum: 20, platforms: ["darwin", "linux"], architectures: ["arm64", "x64"], package_manager: "pnpm" } };
            await fsp.writeFile(temporaryManifest, JSON.stringify(manifest), { mode: 0o600 });
            await fsp.rename(temporaryManifest, path.join(this.directory, `${hash}.json`));
            this.release = manifest;
            return manifest;
        }
        finally {
            await fsp.rm(temporary, { force: true });
            await fsp.rm(temporaryManifest, { force: true });
        }
    }
    artifact(hash: string): {
        manifest: ReleaseManifest;
        bytes: Buffer;
    } | null {
        if (!/^[a-f0-9]{64}$/.test(hash))
            return null;
        try {
            const manifest = JSON.parse(fs.readFileSync(path.join(this.directory, `${hash}.json`), "utf8")) as ReleaseManifest;
            const file = path.join(this.directory, `${hash}.bundle`), stat = fs.statSync(file);
            if (stat.size !== manifest.size_bytes || stat.size > MAX_RELEASE_BYTES || manifest.sha256 !== hash)
                return null;
            const bytes = fs.readFileSync(file);
            return createHash("sha256").update(bytes).digest("hex") === hash ? { manifest, bytes } : null;
        }
        catch {
            return null;
        }
    }
}
export function mountReleases(app: Hono, auth: (c: any) => {
    ok: boolean;
}, release = new SupportedRelease()) {
    app.get("/api/v1/ledger/releases/supported", async (c) => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required." }, 401);
        c.header("Cache-Control", "no-store");
        try {
            return c.json(await release.manifest());
        }
        catch {
            return c.json({ error: "A committed supported release is not available on this hub." }, 503);
        }
    });
    app.get("/api/v1/ledger/releases/:hash/bundle", c => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required." }, 401);
        const artifact = release.artifact(c.req.param("hash"));
        if (!artifact)
            return c.json({ error: "Release artifact unavailable." }, 404);
        c.header("Content-Type", "application/octet-stream");
        c.header("Content-Length", String(artifact.bytes.length));
        c.header("Cache-Control", "private, max-age=31536000, immutable");
        return c.body(new Uint8Array(artifact.bytes));
    });
}
