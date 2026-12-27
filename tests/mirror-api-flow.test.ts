import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureDocumentSnapshot, mirrorDocumentsExact } from "../src/mirror-service";
import { inspectMirrorPair } from "../src/mirror-storage";
import { transferDocumentsPreservingIds } from "../src/transfer-service";
import {
    BASELINE_HASH_VERSION, MIRROR_LINEAGES_PATH, WORKSPACE_IDENTITY_PATH, MirrorOperationError,
    type MirrorDocumentBaseline, type MirrorLineageStore, type MirrorPeerRecord,
} from "../src/mirror-types";
import type { BlockIdentityRow } from "../src/siyuan-api";

const docId = "20260904120000-abcdefg";
const childId = "20260904120100-hijklmn";
const parentId = "20260904115959-opqrstu";
const aBox = "20240922091315-yy1vlf4";
const bBox = "20260907123000-abcdefg";
const aIdentity = "11111111-1111-4111-8111-111111111111";
const bIdentity = "22222222-2222-4222-8222-222222222222";
const remote = { url: "https://memory-b.invalid", token: "fake-test-only" };

interface MemoryDocument {
    id: string;
    path: string;
    hpath: string;
    dom: string;
    attrs: Record<string, string>;
}
interface ApiCall { kernel: string; route: string; path?: string; mutation: boolean; }

// No SiYuan API mocks: only fetch is replaced. Unknown routes fail instead of
// touching a real kernel. The native metadata/error shapes are deliberately
// independent of the production resource helper.
class MemoryKernel {
    files = new Map<string, Blob>();
    docs = new Map<string, MemoryDocument>();
    directories = new Set<string>();
    symlinks = new Set<string>();
    dropSidecarWrites = false;
    failProbe = false;
    missingBox = false;
    failNextAttrs = false;
    mutateBeforeResourceWrite?: string;
    sidecarReadError?: number;
    constructor(readonly identity: string, readonly box: string) {
        this.addDirectory("data/assets");
        this.addDirectory(`data/${box}`);
    }
    addDirectory(path: string): void {
        const parts = path.split("/");
        for (let index = 1; index <= parts.length; index += 1) this.directories.add(parts.slice(0, index).join("/"));
    }
    put(path: string, value: string | Blob): void {
        this.addDirectory(path.slice(0, path.lastIndexOf("/")));
        this.files.set(path, typeof value === "string" ? new Blob([value]) : value);
    }
    addDocument(dom: string, attrs: Record<string, string> = {}, id = docId, path = `/${id}.sy`, hpath = "/Doc"): MemoryDocument {
        const doc = { id, path, hpath, dom, attrs: { id, title: hpath.split("/").pop()!, updated: "20260904120000", ...attrs } };
        this.docs.set(id, doc);
        this.addDirectory(`data/${this.box}${path.slice(0, path.lastIndexOf("/"))}`);
        return doc;
    }
    entries(path: string) {
        if (!this.directories.has(path)) return null;
        const paths = new Set([...this.directories, ...this.files.keys(), ...[...this.docs.values()].map((doc) => `data/${this.box}${doc.path}`)]);
        return [...paths].filter((item) => item.startsWith(`${path}/`) && !item.slice(path.length + 1).includes("/"))
            .map((item) => ({ name: item.slice(path.length + 1), isDir: this.directories.has(item), isSymlink: this.symlinks.has(item), updated: 1 }));
    }
    assetLinks(doc: MemoryDocument): string[] {
        const links: string[] = [];
        for (const tag of doc.dom.matchAll(/<(?:img|span|a|audio|video|source)\b[^>]*>/g)) {
            for (const attr of tag[0].matchAll(/\b(?:src|href|data-href|data-id)="([^"]+)"/g)) {
                const value = attr[1].replace(/&amp;/g, "&");
                if (value.startsWith("assets/")) links.push(value.replace(/(\.pdf)\/[^?#/]+(?=[?#]|$)/, "$1"));
            }
        }
        for (const [key, value] of Object.entries(doc.attrs)) if (key.startsWith("custom-data-assets") && value) links.push(value);
        return [...new Set(links)];
    }
    rows(): BlockIdentityRow[] {
        return [...this.docs.values()].flatMap((doc) => {
            const childIds = [...new Set([...doc.dom.matchAll(/data-node-id="([^"]+)"/g)].map((match) => match[1]))].filter((id) => id !== doc.id);
            return [doc.id, ...childIds].map((id) => ({
                id, parent_id: id === doc.id ? "" : doc.id, root_id: doc.id, box: this.box, path: doc.path, hpath: doc.hpath,
                type: id === doc.id ? "d" : "p", subtype: "",
                ial: id === doc.id ? Object.entries(doc.attrs).map(([key, value]) => `${key}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`).join(" ") : "",
            }));
        });
    }
    async store(): Promise<MirrorLineageStore> { return JSON.parse(await this.files.get(MIRROR_LINEAGES_PATH)!.text()); }
    async baseline(): Promise<MirrorDocumentBaseline | undefined> {
        const store = await this.store();
        return Object.values(store.peers)[0].baselines[docId];
    }
}

let a: MemoryKernel;
let b: MemoryKernel;
let calls: ApiCall[];
const json = (data: unknown, code = 0, msg = "") => new Response(JSON.stringify({ code, msg, data }), { status: 200 });
const nativeMissing = () => new Response(JSON.stringify({ code: 404, msg: "file not found", data: null }), { status: 202 });

async function seedPair(baseline?: MirrorDocumentBaseline): Promise<void> {
    for (const [kernel, peer] of [[a, b], [b, a]]) {
        kernel.put(WORKSPACE_IDENTITY_PATH, JSON.stringify({ schemaVersion: 1, workspaceId: kernel.identity, createdAt: "now" }));
        const record: MirrorPeerRecord = {
            pairId: "33333333-3333-4333-8333-333333333333", localWorkspaceId: kernel.identity, peerWorkspaceId: peer.identity,
            notebookIds: [kernel.box], notebookMappings: [{ localNotebookId: kernel.box, remoteNotebookId: peer.box }],
            createdAt: "now", updatedAt: "now", baselines: baseline ? { [docId]: baseline } : {},
        };
        kernel.put(MIRROR_LINEAGES_PATH, JSON.stringify({ schemaVersion: 1, workspaceId: kernel.identity, peers: { [peer.identity]: record } }));
    }
    calls.length = 0;
}

beforeEach(async () => {
    a = new MemoryKernel(aIdentity, aBox); b = new MemoryKernel(bIdentity, bBox); calls = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input, "https://memory-a.invalid");
        if (!["memory-a.invalid", "memory-b.invalid"].includes(url.hostname)) throw new Error(`Unexpected network host ${url.hostname}`);
        const kernel = url.hostname === "memory-b.invalid" ? b : a;
        const route = url.pathname;
        const form = init?.body instanceof FormData ? init.body : undefined;
        const body = form ? {} : JSON.parse(String(init?.body ?? "{}"));
        const call: ApiCall = { kernel: kernel.identity, route, path: form ? String(form.get("path")) : body.path, mutation: false };
        calls.push(call);
        const doc = kernel.docs.get(body.id);
        switch (route) {
            case "/api/system/version": return json(kernel === a ? "3.9.1" : "3.8.12");
            case "/api/notebook/lsNotebooks": return json({ notebooks: kernel.missingBox ? [] : [{ id: kernel.box, name: "Notes", closed: false }] });
            case "/api/notebook/getEncryptedNotebookStatus": return json({ boxes: [] });
            case "/api/file/getFile": {
                if (body.path.endsWith(".sya") && kernel.sidecarReadError) {
                    return new Response(JSON.stringify({ code: kernel.sidecarReadError, msg: "sidecar denied" }), { status: 202 });
                }
                const file = kernel.files.get(body.path);
                return file ? new Response(file, { status: 200 }) : nativeMissing();
            }
            case "/api/file/readDir": {
                const entries = kernel.entries(body.path);
                return entries ? json(entries) : json(null, 404, "path does not exist");
            }
            case "/api/asset/resolveAssetPath": {
                const [relative, query] = String(body.path).split("?");
                const params = new URLSearchParams(query);
                const box = params.get("box");
                let path = box ? `data/${box}/${relative}` : `data/${relative}`;
                if (!kernel.files.has(path) && !box) path = [...kernel.files.keys()].sort().find((file) => file.endsWith(`/${relative}`)) ?? path;
                return kernel.files.has(path) ? json(`C:\\memory-${kernel.identity}\\${path.replace(/\//g, "\\")}`) : json(null, -1, "resource not found");
            }
            case "/api/asset/getDocAssets": {
                if (!doc) throw new Error("Mock document missing");
                const links = kernel.assetLinks(doc);
                return json(body.retainQueryStr ? links : links.map((link) => link.split("?")[0]));
            }
            case "/api/filetree/getDoc": return doc ? json({ box: kernel.box, path: doc.path }) : json(null, -1, "document missing");
            case "/api/filetree/getHPathByID": return doc ? json(doc.hpath) : json(null, -1, "document missing");
            case "/api/block/getBlockDOM": return doc ? json({ dom: doc.dom }) : json(null, -1, "document missing");
            case "/api/attr/getBlockAttrs": return doc ? json(doc.attrs) : json(null, -1, "document missing");
            case "/api/query/sql": {
                const stmt = String(body.stmt);
                if (stmt.includes("AS linker_probe")) return json(kernel.failProbe ? [] : [{ linker_probe: 0 }]);
                const root = /root_id = '([^']+)'/.exec(stmt)?.[1];
                const ids = [...stmt.matchAll(/'(\d{14}-[a-z0-9]{7})'/g)].map((match) => match[1]);
                const cursor = /id > '([^']+)'/.exec(stmt)?.[1] ?? "";
                const rows = kernel.rows().filter((row) => (root ? row.root_id === root : ids.includes(row.id)) && row.id > cursor)
                    .sort((left, right) => left.id.localeCompare(right.id));
                return json(rows.slice(0, 256));
            }
            case "/api/file/putFile": {
                call.mutation = true;
                const path = String(form!.get("path"));
                const blob = form!.get("file") as Blob;
                if (kernel.dropSidecarWrites && path.endsWith(".sya")) return json(null);
                kernel.put(path, blob);
                if (kernel.mutateBeforeResourceWrite && path === MIRROR_LINEAGES_PATH) {
                    const record = Object.values(JSON.parse(await blob.text()).peers)[0] as MirrorPeerRecord;
                    if (record.pendingOperation) kernel.put(kernel.mutateBeforeResourceWrite, "independent writer");
                }
                return json(null);
            }
            case "/api/filetree/createDocWithMd": {
                call.mutation = true;
                const parent = body.parentID ? kernel.docs.get(body.parentID) : undefined;
                const path = parent ? `${parent.path.slice(0, -3)}/${body.id}.sy` : `/${body.id}.sy`;
                kernel.addDocument(`<div data-node-id="${body.id}">Placeholder</div>`, {}, body.id, path, body.path);
                return json(body.id);
            }
            case "/api/block/updateBlock":
                call.mutation = true;
                if (!doc) return json(null, -1, "document missing");
                doc.dom = body.data; return json(null);
            case "/api/attr/setBlockAttrs":
                call.mutation = true;
                if (kernel.failNextAttrs) { kernel.failNextAttrs = false; return json(null, 500, "injected attrs failure"); }
                if (!doc) return json(null, -1, "document missing");
                for (const [key, value] of Object.entries(body.attrs)) {
                    if (value === "") delete doc.attrs[key]; else doc.attrs[key] = String(value);
                }
                return json(null);
            case "/api/filetree/removeDocByID": call.mutation = true; kernel.docs.delete(body.id); return json(null);
            case "/api/sqlite/flushTransaction":
            case "/api/ui/reloadFiletree": return json(null);
            default: throw new Error(`Unexpected memory API ${route}`);
        }
    }));
    await seedPair();
});
afterEach(() => vi.unstubAllGlobals());

const bodyDom = (body = "Body") => `<div data-node-id="${childId}" data-type="NodeParagraph"><div contenteditable="true">${body}</div></div>`;
const contentMutations = () => calls.filter((call) => call.mutation && call.path !== MIRROR_LINEAGES_PATH && call.path !== WORKSPACE_IDENTITY_PATH);
const beforeWriteError = async (operation: Promise<unknown>, cause: string) => {
    const error = await operation.catch((value) => value);
    expect(error).toBeInstanceOf(MirrorOperationError);
    expect(error.details.state).toBe("before-write");
    expect(error.details.cause).toContain(cause);
    expect(contentMutations()).toEqual([]);
    expect(calls.some((call) => call.mutation)).toBe(false);
    return error;
};

function addPdf(kernel: MemoryKernel, scope: "global" | "notebook" | "document", annotation = true): { path: string; link: string } {
    const path = scope === "global" ? "data/assets/paper.pdf" : scope === "notebook"
        ? `data/${kernel.box}/assets/paper.pdf` : `data/${kernel.box}/${docId}/assets/paper.pdf`;
    const link = scope === "global" ? "assets/paper.pdf" : scope === "notebook"
        ? `assets/paper.pdf?box=${kernel.box}` : `assets/paper.pdf?dataPath=${encodeURIComponent(path.slice(5))}`;
    kernel.put(path, "pdf-bytes");
    if (annotation) kernel.put(`${path}.sya`, "annotation-bytes");
    kernel.addDocument(bodyDom(`<span data-type="a" data-href="${link}">PDF</span>`), { "custom-data-assets": link });
    return { path, link };
}

describe("actual exact mirror API flow in isolated memory kernels", () => {
    it("prevents all writes when a kernel cannot read the expected schema", async () => {
        b.failProbe = true;
        await expect(transferDocumentsPreservingIds([docId], undefined, remote)).rejects.toThrow("Destination SiYuan 3.8.12: Readonly SQL");
        expect(calls.some((call) => call.mutation)).toBe(false);
    });

    it("rejects stale mappings in either direction before metadata or document writes", async () => {
        a.missingBox = true;
        await beforeWriteError(transferDocumentsPreservingIds([docId], undefined, remote), "Missing source notebook");
        await beforeWriteError(transferDocumentsPreservingIds([docId], remote, undefined), "Missing destination notebook");
    });

    it.each(["global", "notebook", "document"] as const)("pushes %s PDF and sidecar through verified pending and common baseline commit", async (scope) => {
        const { path } = addPdf(a, scope);
        const expectedPath = path.replace(`data/${aBox}/`, `data/${bBox}/`);
        await expect(transferDocumentsPreservingIds([docId], undefined, remote)).resolves.toMatchObject({ count: 1 });
        expect(await b.files.get(expectedPath)!.text()).toBe("pdf-bytes");
        expect(await b.files.get(`${expectedPath}.sya`)!.text()).toBe("annotation-bytes");
        const baseline = await b.baseline();
        expect(baseline?.hashVersion).toBe(BASELINE_HASH_VERSION);
        expect(baseline?.assets).toHaveLength(2);
        expect(await a.baseline()).toEqual(baseline);
        expect((await inspectMirrorPair(undefined, remote)).pending).toBe(false);
        const pendingWrite = calls.findIndex((call) => call.mutation && call.path === MIRROR_LINEAGES_PATH);
        const firstContentWrite = calls.findIndex((call) => contentMutations().includes(call));
        expect(pendingWrite).toBeLessThan(firstContentWrite);
        const finalSidecarRead = calls.findLastIndex((call) => call.route === "/api/file/getFile" && call.path === `${expectedPath}.sya`);
        const finalMetadataWrite = calls.findLastIndex((call) => call.mutation && call.path === MIRROR_LINEAGES_PATH);
        expect(finalSidecarRead).toBeLessThan(finalMetadataWrite);
        expect(contentMutations().some((call) => call.path?.endsWith(".sy"))).toBe(false);
        expect(await b.files.get(MIRROR_LINEAGES_PATH)!.text()).not.toContain(remote.token);
    });

    it.each(["notebook", "document"] as const)("pulls %s resources using the inverse notebook mapping", async (scope) => {
        const { path } = addPdf(b, scope);
        await expect(transferDocumentsPreservingIds([docId], remote, undefined)).resolves.toMatchObject({ count: 1 });
        const expectedPath = path.replace(`data/${bBox}/`, `data/${aBox}/`);
        expect(await a.files.get(`${expectedPath}.sya`)!.text()).toBe("annotation-bytes");
        expect(a.docs.get(docId)?.dom).not.toContain(`box=${bBox}`);
        expect(a.docs.get(docId)?.dom).not.toContain(encodeURIComponent(`${bBox}/${docId}/assets/paper.pdf`));
        expect((await a.baseline())?.path).toBe(`data/${aBox}/${docId}.sy`);
        expect(await b.baseline()).toEqual(await a.baseline());
    });

    it("mirrors functional box context while preserving plain text, escaped examples and unrelated attributes", async () => {
        const link = `assets/a.png?box=${aBox}`;
        const plain = `ordinary ${link} 🙂 &lt;img src=&quot;${link}&quot;&gt;`;
        a.put(`data/${aBox}/assets/a.png`, "image");
        a.addDocument(bodyDom(`${plain}<img src="${link}">`), { unrelated: link, "custom-data-assets": link });
        await mirrorDocumentsExact([docId], undefined, remote);
        expect(b.docs.get(docId)?.dom).toContain(plain);
        expect(b.docs.get(docId)?.dom).toContain(`src="assets/a.png?box=${bBox}"`);
        expect(b.docs.get(docId)?.attrs.unrelated).toBe(link);
        expect(b.docs.get(docId)?.attrs["custom-data-assets"]).toBe(`assets/a.png?box=${bBox}`);
        expect((await captureDocumentSnapshot(docId)).baseline.fingerprint).toBe((await captureDocumentSnapshot(docId, remote)).baseline.fingerprint);
    });

    it("mirrors ordinary spaced filenames and native single-link metadata", async () => {
        const link = "assets/普通 图片.png";
        a.put(`data/${link}`, "image");
        a.addDocument(bodyDom(`<img src="${link}">`), { "custom-data-assets": link });
        await mirrorDocumentsExact([docId], undefined, remote);
        expect(await b.files.get(`data/${link}`)!.text()).toBe("image");
        expect(b.docs.get(docId)?.attrs["custom-data-assets"]).toBe(link);
        expect((await b.baseline())?.assets).toHaveLength(1);
    });

    it("creates required ancestors but keeps document and block IDs unchanged", async () => {
        a.addDocument(`<div data-node-id="${parentId}">Parent</div>`, {}, parentId, `/${parentId}.sy`, "/Parent");
        a.addDocument(bodyDom(), {}, docId, `/${parentId}/${docId}.sy`, "/Parent/Doc");
        await mirrorDocumentsExact([docId], undefined, remote);
        expect(b.docs.get(parentId)?.path).toBe(`/${parentId}.sy`);
        expect(b.docs.get(docId)?.path).toBe(`/${parentId}/${docId}.sy`);
        expect(b.docs.get(docId)?.dom).toContain(childId);
    });

    it("accepts a truly missing optional sidecar but stops on denied sidecar reads", async () => {
        addPdf(a, "global", false);
        await mirrorDocumentsExact([docId], undefined, remote);
        expect((await b.baseline())?.assets).toHaveLength(1);
        calls.length = 0;
        a.sidecarReadError = 403;
        await beforeWriteError(mirrorDocumentsExact([docId], undefined, remote), "sidecar denied");
    });

    it.each(["pdf", "sidecar", "extra"])("stops %s resource conflicts before writes even with first-sync document adoption", async (mode) => {
        const { path } = addPdf(a, "global", mode !== "extra");
        b.put(path, mode === "pdf" ? "different PDF" : "pdf-bytes");
        if (mode !== "pdf") b.put(`${path}.sya`, "target annotations");
        await beforeWriteError(mirrorDocumentsExact([docId], undefined, remote, { adoptFirstBaselineConflicts: true }),
            mode === "extra" ? "extra PDF annotations" : "asset hash conflict");
        expect(b.docs.size).toBe(0);
    });

    it("stops target global shadowing before creating a local resource or document", async () => {
        addPdf(a, "notebook"); b.put("data/assets/paper.pdf", "other document's PDF");
        await beforeWriteError(mirrorDocumentsExact([docId], undefined, remote), "shadow another binding");
    });

    it("rejects undeclared custom emoji document-icon files before any mutation", async () => {
        a.addDocument(bodyDom("普通文字 🙂"), { icon: "custom-face.svg" });
        await beforeWriteError(mirrorDocumentsExact([docId], undefined, remote), "custom emoji document icons");
        expect(b.docs.size).toBe(0);
    });

    it("stops unsafe target resource directory links before any mutation", async () => {
        addPdf(a, "global"); b.symlinks.add("data/assets");
        await beforeWriteError(mirrorDocumentsExact([docId], undefined, remote), "unsafe target global assets root");
    });

    it("does not overwrite a resource changed between preflight and its write", async () => {
        addPdf(a, "global"); b.mutateBeforeResourceWrite = "data/assets/paper.pdf";
        const error = await mirrorDocumentsExact([docId], undefined, remote).catch((value) => value);
        expect(error.details.state).toBe("rolled-back");
        expect(error.details.cause).toContain("resource changed before write");
        expect(await b.files.get("data/assets/paper.pdf")!.text()).toBe("independent writer");
        expect(contentMutations()).toEqual([]);
    });

    it("refuses to commit when the final destination PDF sidecar is missing", async () => {
        addPdf(a, "global"); b.dropSidecarWrites = true;
        const error = await mirrorDocumentsExact([docId], undefined, remote).catch((value) => value);
        expect(error.details.state).toBe("rolled-back");
        expect(error.details.cause).toContain("final verification differs");
        expect(await b.baseline()).toBeUndefined();
        expect(b.docs.size).toBe(0);
        expect(error.details.residualAssetPaths).toContain("data/assets/paper.pdf");
    });

    it("rolls back the actual mapped representation, not raw source context", async () => {
        const { link } = addPdf(a, "notebook");
        await mirrorDocumentsExact([docId], undefined, remote);
        const original = b.docs.get(docId)!.dom;
        const previousBaseline = await b.baseline();
        a.docs.get(docId)!.dom = bodyDom(`New <span data-type="a" data-href="${link}">PDF</span>`);
        b.failNextAttrs = true; calls.length = 0;
        const error = await mirrorDocumentsExact([docId], undefined, remote).catch((value) => value);
        expect(error.details.state).toBe("rolled-back");
        expect(error.details.rollbackErrors).toEqual([]);
        expect(b.docs.get(docId)?.dom).toBe(original);
        expect(await b.baseline()).toEqual(previousBaseline);
        expect((await inspectMirrorPair(undefined, remote)).pending).toBe(false);
    });
});

describe("old common baseline protection through actual API flow", () => {
    it("migrates a v5 global baseline only after proving destination unchanged and sidecars conflict-free", async () => {
        addPdf(a, "global"); addPdf(b, "global", false);
        const old = (await captureDocumentSnapshot(docId, remote)).legacyBaseline!;
        expect(old.hashVersion).toBe(5);
        expect(old.assets).toHaveLength(1);
        await seedPair(old);
        a.docs.get(docId)!.dom = a.docs.get(docId)!.dom.replace("PDF</span>", "Updated PDF</span>");
        await mirrorDocumentsExact([docId], undefined, remote);
        expect((await b.baseline())?.hashVersion).toBe(6);
        expect((await b.baseline())?.assets).toHaveLength(2);
    });

    it.each(["body", "asset"])("does not let first-sync adoption bypass v5 destination %s edits", async (mode) => {
        addPdf(a, "global", false); addPdf(b, "global", false);
        const old = (await captureDocumentSnapshot(docId, remote)).legacyBaseline!;
        await seedPair(old);
        if (mode === "body") b.docs.get(docId)!.dom = b.docs.get(docId)!.dom.replace("PDF</span>", "Independent edit</span>");
        else b.put("data/assets/paper.pdf", "independent changed PDF");
        await beforeWriteError(mirrorDocumentsExact([docId], undefined, remote, { adoptFirstBaselineConflicts: true }), "cannot prove the destination unchanged");
    });

    it("blocks unsupported older formats when current full states differ", async () => {
        a.addDocument(bodyDom("Source")); b.addDocument(bodyDom("Destination"));
        const snapshot = await captureDocumentSnapshot(docId, remote);
        await seedPair({ ...snapshot.baseline, hashVersion: 4, fingerprint: "unknown-v4-inputs" });
        await beforeWriteError(mirrorDocumentsExact([docId], undefined, remote, { adoptFirstBaselineConflicts: true }), "old baseline v4");
    });

    it("upgrades an unsupported old format only after complete current-format convergence", async () => {
        addPdf(a, "document"); addPdf(b, "document");
        const snapshot = await captureDocumentSnapshot(docId, remote);
        await seedPair({ ...snapshot.baseline, hashVersion: 4, fingerprint: "unknown-v4-inputs" });
        await mirrorDocumentsExact([docId], undefined, remote);
        expect((await b.baseline())?.hashVersion).toBe(BASELINE_HASH_VERSION);
        expect((await b.baseline())?.assets).toHaveLength(2);
    });
});
