import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
    downloadWorkspaceFile: vi.fn(),
    downloadWorkspaceFileIfExists: vi.fn(),
    isEncryptedNotebook: vi.fn(),
    listNotebooks: vi.fn(),
    readWorkspaceDirectoryIfExists: vi.fn(),
    resolveAssetPath: vi.fn(),
}));
vi.mock("../src/siyuan-api", () => api);

import {
    MirrorAssetAccess, collectMirrorAssets, logicalResourceMapper, mappedResourceMapper,
    mapDomResources, mapResourceAttrs, parseResourceLink, preflightMirrorAssets,
} from "../src/mirror-assets";
import type { MirrorDocumentSnapshot } from "../src/mirror-types";

const box = "20240922091315-yy1vlf4";
const mappedBox = "20260907123000-abcdefg";
const id = "20260904120000-abcdefg";
const parentId = "20260904115959-hijklmn";
const location = { notebookId: box, path: `data/${box}/${id}.sy` };
const files = new Map<string, Blob>();
const directories = new Set<string>();
const symlinks = new Set<string>();
const hash = async (blob: Blob) => `hash:${await blob.text()}`;
const addDirectory = (path: string) => {
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index += 1) directories.add(parts.slice(0, index).join("/"));
};
const put = (path: string, value = "bytes") => {
    addDirectory(path.slice(0, path.lastIndexOf("/")));
    files.set(path, new Blob([value]));
};

beforeEach(() => {
    vi.resetAllMocks();
    files.clear(); directories.clear(); symlinks.clear();
    addDirectory("data/assets"); addDirectory(`data/${box}`);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected real network request"); }));
    api.isEncryptedNotebook.mockResolvedValue(false);
    api.listNotebooks.mockResolvedValue([{ id: box, name: "Notes", closed: false }]);
    api.resolveAssetPath.mockImplementation(async (link: string) => `/workspace/data/${parseResourceLink(link).relative}`);
    api.downloadWorkspaceFile.mockImplementation(async (path: string) => {
        if (!files.has(path)) throw new Error(`Missing mock file ${path}`);
        return files.get(path)!;
    });
    api.downloadWorkspaceFileIfExists.mockImplementation(async (path: string) => files.get(path) ?? null);
    api.readWorkspaceDirectoryIfExists.mockImplementation(async (path: string) => {
        if (!directories.has(path)) return null;
        return [...directories, ...files.keys()].filter((item) => item.startsWith(`${path}/`) && !item.slice(path.length + 1).includes("/"))
            .map((item) => ({ name: item.slice(path.length + 1), isDir: directories.has(item), isSymlink: symlinks.has(item), updated: 1 }));
    });
});
afterEach(() => vi.unstubAllGlobals());

const capture = (links: string[], dom = "<p>普通文字 🙂</p>", attrs = {}) => collectMirrorAssets(location, dom, attrs, [], links, new MirrorAssetAccess(), hash);
const assetSnapshot = (path: string, documentId = id) => ({
    ...location, documentId, dom: "", attrs: {}, managedAttrs: {}, identityRows: [], blockIds: [documentId], hpath: "/Doc",
    assets: [{ path, logicalPath: path, content: new Blob(["bytes"]), sha256: "hash:bytes", kind: "file" }],
    assetReferences: [{ link: "assets/a.png", path, pdf: false }],
    baseline: { assets: [] },
} as MirrorDocumentSnapshot);

describe("resource location and dependency safety", () => {
    it.each([
        "assets/../secret", "assets/%2e%2e/secret", "assets/%252e%252e/secret", "assets/a\\b", "assets/a//b",
        "assets/a?box=invalid", `assets/a?box=${box}&box=${box}`, `assets/a?box=${box}&dataPath=assets/a`,
        "assets/a?dataPath=../conf.json", "assets/a?dataPath=%2Fassets%2Fa", "assets/a?dataPath=C%3A%2Ftemp%2Fa",
        "assets/a?dataPath=", "assets/a?box=", "assets/a?dataPath=%zz",
    ])("rejects unsafe/ambiguous link %s", (link) => {
        expect(() => parseResourceLink(link)).toThrow("resource");
    });

    it("captures a PDF and its existing physical sidecar independently of query syntax", async () => {
        put(`data/${box}/assets/paper.pdf`, "pdf");
        put(`data/${box}/assets/paper.pdf.sya`, "annotations");
        api.resolveAssetPath.mockResolvedValue(`C:\\workspace\\data\\${box}\\assets\\paper.pdf`);
        const result = await capture([`data/assets/paper.pdf?box=${box}`]);
        expect(result.assets.map((item) => [item.path, item.logicalPath, item.sha256])).toEqual([
            [`data/${box}/assets/paper.pdf`, "data/@notebook/assets/paper.pdf", "hash:pdf"],
            [`data/${box}/assets/paper.pdf.sya`, "data/@notebook/assets/paper.pdf.sya", "hash:annotations"],
        ]);
        expect(api.downloadWorkspaceFileIfExists).toHaveBeenCalledWith(`data/${box}/assets/paper.pdf.sya`, undefined);
        expect(result.legacyAssets).toBeUndefined();
    });

    it("accepts an explicitly absent sidecar but does not swallow an optional-read failure", async () => {
        put("data/assets/paper.pdf");
        expect((await capture(["data/assets/paper.pdf"])).assets).toHaveLength(1);
        api.downloadWorkspaceFileIfExists.mockRejectedValue(new Error("permission denied"));
        await expect(capture(["data/assets/paper.pdf"])).rejects.toThrow("permission denied");
    });

    it("resolves document-local dataPath without trusting the unrelated global resolver", async () => {
        const path = `data/${box}/${parentId}/assets/文档 图片.png`;
        put(path);
        const result = await capture([`data/assets/文档%20图片.png?dataPath=${encodeURIComponent(path.slice(5))}`]);
        expect(result.assets[0]).toMatchObject({ path, logicalPath: `data/@notebook/${parentId}/assets/文档 图片.png` });
        expect(api.resolveAssetPath).not.toHaveBeenCalled();
    });

    it("rejects a native box fallback into global assets instead of claiming the declared location", async () => {
        put("data/assets/a.png");
        await expect(capture([`data/assets/a.png?box=${box}`])).rejects.toThrow("outside its declared assets root");
    });

    it("rejects resources resolved into an unallowed notebook", async () => {
        api.resolveAssetPath.mockResolvedValue(`/workspace/data/${mappedBox}/assets/a.png`);
        await expect(capture(["data/assets/a.png"])).rejects.toThrow("outside the allowed scope");
    });

    it("rejects a data-relative path under an unregistered notebook", async () => {
        const path = `data/${box}/assets/a.png`;
        put(path);
        api.listNotebooks.mockResolvedValue([]);
        await expect(capture([`data/assets/a.png?dataPath=${encodeURIComponent(path.slice(5))}`])).rejects.toThrow("registered notebook");
    });

    it.each(["data/assets", "data/assets/a.png"])("rejects source symlink %s before reading its bytes", async (path) => {
        put("data/assets/a.png"); symlinks.add(path);
        await expect(capture(["data/assets/a.png"])).rejects.toThrow("symbolic link");
        expect(api.downloadWorkspaceFile).not.toHaveBeenCalled();
    });

    it("rejects encrypted, directory and HTML dependencies", async () => {
        put(`data/${box}/assets/a.png`);
        api.resolveAssetPath.mockResolvedValue(`/workspace/data/${box}/assets/a.png`);
        api.isEncryptedNotebook.mockResolvedValue(true);
        await expect(capture(["data/assets/a.png"])).rejects.toThrow("encrypted");
        api.isEncryptedNotebook.mockResolvedValue(false);
        addDirectory("data/assets/bundle");
        api.resolveAssetPath.mockResolvedValue("/workspace/data/assets/bundle");
        await expect(capture(["data/assets/bundle"])).rejects.toThrow("directory resource bundles");
        await expect(capture(["data/assets/page.html"])).rejects.toThrow("HTML resource bundles");
    });

    it.each([
        '<div data-type="NodeWidget" data-src="widgets/test"></div>',
        '<img class="emoji" src="/emojis/custom.svg">',
        '<iframe src="widgets/test/index.html"></iframe>',
        '<img src="../private/image.png">',
        '<div data-type="NodeHTMLBlock">unverified HTML</div>',
        '<img srcset="assets/a.png 1x, assets/b.png 2x">',
        '<div style="background:url(assets/a.png)"></div>',
        '<link href="assets/style.css" rel="stylesheet">',
    ])("rejects unsupported live dependencies %s", async (dom) => {
        await expect(capture([], dom)).rejects.toThrow("resource");
        expect(api.downloadWorkspaceFile).not.toHaveBeenCalled();
    });

    it("rejects bare custom emoji icon filenames while preserving ordinary emoji metadata", async () => {
        await expect(capture([], "<p>普通文字 🙂</p>", { icon: "custom-face.svg" })).rejects.toThrow("custom emoji");
        expect((await capture([], "<p>普通文字 🙂</p>", { icon: "1f600" })).assets).toEqual([]);
        expect(mapResourceAttrs({ icon: "🙂" }, (value) => value)).toEqual({ icon: "🙂" });
    });

    it("keeps ordinary filenames containing spaces intact in resource metadata", async () => {
        put("data/assets/普通 图片.png");
        const link = "assets/普通 图片.png";
        const result = await capture([`data/${link}`], "<p>普通文字</p>", { "custom-data-assets": link });
        expect(result.assets.map((asset) => asset.path)).toEqual([`data/${link}`]);
        expect(mapResourceAttrs({ "custom-data-assets": `${link}?box=${box}` }, mappedResourceMapper(location, new MirrorAssetAccess(), () => mappedBox)))
            .toEqual({ "custom-data-assets": `${link}?box=${mappedBox}` });
    });

    it("reconstructs the v5 deduplicated dependency list for non-location query aliases", async () => {
        put("data/assets/a.png");
        const result = await capture(["data/assets/a.png?page=1", "data/assets/a.png?page=2"]);
        expect(result.assets).toHaveLength(1);
        expect(result.legacyAssets).toEqual([{ path: "data/assets/a.png", sha256: "hash:bytes" }]);
    });

    it("rejects HTML hidden behind a non-HTML display URL", async () => {
        const path = `data/${box}/assets/bundle.html`;
        put(path, "<img src='missing.png'>");
        await expect(capture([`data/assets/image.png?dataPath=${encodeURIComponent(path.slice(5))}`])).rejects.toThrow("HTML resource bundles");
    });

    it("leaves commented-out resource examples unchanged and does not collect them", async () => {
        const dom = `<!-- <img src="assets/a.png?box=${box}"> --><p>普通文字 🙂</p>`;
        const mapper = mappedResourceMapper(location, new MirrorAssetAccess(), () => mappedBox);
        expect(mapDomResources(dom, mapper)).toBe(dom);
        expect((await capture([], dom)).assets).toEqual([]);
    });

    it("maps only functional context attributes and keeps plain text, examples and unrelated attributes", () => {
        const link = `assets/a.png?box=${box}`;
        const plain = `text ${link} 🙂 &lt;img src=&quot;${link}&quot;&gt;`;
        const dom = `<div data-node-id="${id}" custom-reference="${link}">${plain}<img src="${link}"><span data-type="a" data-href="${link}">link</span></div>`;
        const access = new MirrorAssetAccess();
        const mapped = mapDomResources(dom, mappedResourceMapper(location, access, () => mappedBox));
        expect(mapped).toContain(plain);
        expect(mapped).toContain(`custom-reference="${link}"`);
        expect(mapped).toContain(`data-node-id="${id}"`);
        expect(mapped).toContain(`src="assets/a.png?box=${mappedBox}"`);
        expect(mapped).toContain(`data-href="assets/a.png?box=${mappedBox}"`);
        const attrs = { "custom-data-assets": link, unrelated: link };
        expect(mapResourceAttrs(attrs, mappedResourceMapper(location, access, () => mappedBox))).toEqual({
            "custom-data-assets": `assets/a.png?box=${mappedBox}`, unrelated: link,
        });
        const normalized = mapDomResources(dom, logicalResourceMapper(location, access));
        expect(normalized).toContain("box=%40notebook");
    });

    it("maps dataPath and PDF annotation attributes without changing annotation IDs", async () => {
        const dataPath = `${box}/${parentId}/assets/paper.pdf`;
        const link = `assets/paper.pdf/annotation-1?dataPath=${encodeURIComponent(dataPath)}`;
        const dom = `<span data-type="file-annotation-ref" data-id="${link}">annotation</span>`;
        const mapped = mapDomResources(dom, mappedResourceMapper(location, new MirrorAssetAccess(), () => mappedBox));
        expect(mapped).toContain(`assets/paper.pdf/annotation-1?dataPath=${encodeURIComponent(`${mappedBox}/${parentId}/assets/paper.pdf`)}`);
        put(`data/${dataPath}`); put(`data/${dataPath}.sya`);
        const result = await capture([], dom);
        expect(result.assets.map((item) => item.path)).toEqual([`data/${dataPath}`, `data/${dataPath}.sya`]);
    });

    it("keeps different real dataPath bindings distinct in logical DOM identity", () => {
        const mapper = logicalResourceMapper(location, new MirrorAssetAccess());
        const global = mapDomResources('<img src="assets/a.png?dataPath=assets%2Fa.png">', mapper);
        const local = mapDomResources(`<img src="assets/a.png?dataPath=${encodeURIComponent(`${box}/assets/a.png`)}">`, mapper);
        expect(global).not.toBe(local);
    });
});

describe("batched target namespace preflight", () => {
    it("rejects existing global shadowing of a planned notebook-local resource before writes", async () => {
        put("data/assets/a.png");
        const snapshot = assetSnapshot(`data/${box}/assets/a.png`);
        await expect(preflightMirrorAssets([snapshot], new MirrorAssetAccess(), new MirrorAssetAccess(), (id) => id, hash))
            .rejects.toThrow("shadow another binding");
        expect(api.downloadWorkspaceFileIfExists).not.toHaveBeenCalled();
    });

    it("rejects creating a global file that would retarget another document-local file", async () => {
        put(`data/${box}/${parentId}/assets/a.png`);
        await expect(preflightMirrorAssets([assetSnapshot("data/assets/a.png")], new MirrorAssetAccess(), new MirrorAssetAccess(), (id) => id, hash))
            .rejects.toThrow("shadow another binding");
    });

    it("rejects two differently located planned files with the same native lookup name", async () => {
        await expect(preflightMirrorAssets([assetSnapshot("data/assets/a.png"), assetSnapshot(`data/${box}/assets/a.png`)],
            new MirrorAssetAccess(), new MirrorAssetAccess(), (id) => id, hash)).rejects.toThrow("shadow each other");
    });

    it("rejects target symlinks and does not swallow target directory read failures", async () => {
        put(`data/${box}/assets/a.png`); symlinks.add(`data/${box}/assets`);
        await expect(preflightMirrorAssets([assetSnapshot("data/assets/a.png")], new MirrorAssetAccess(), new MirrorAssetAccess(), (id) => id, hash))
            .rejects.toThrow("directory link");
        api.readWorkspaceDirectoryIfExists.mockRejectedValue(new Error("forbidden"));
        await expect(preflightMirrorAssets([assetSnapshot("data/assets/a.png")], new MirrorAssetAccess(), new MirrorAssetAccess(), (id) => id, hash))
            .rejects.toThrow("forbidden");
    });

    it("uses the complete native lookup suffix when ordinary subfolders contain an assets directory", async () => {
        put(`data/${box}/assets/a.png`, "unrelated bytes");
        const path = "data/assets/nested/assets/a.png";
        const result = await preflightMirrorAssets([assetSnapshot(path)], new MirrorAssetAccess(), new MirrorAssetAccess(), (id) => id, hash);
        expect([...result.keys()]).toEqual([path]);
    });

    it("reuses target directory metadata across two documents without reading unrelated content", async () => {
        put(`data/${box}/unrelated.sy`, "private document");
        const result = await preflightMirrorAssets([assetSnapshot("data/assets/a.png"), assetSnapshot("data/assets/a.png", parentId)],
            new MirrorAssetAccess(), new MirrorAssetAccess(), (id) => id, hash);
        expect([...result.keys()]).toEqual(["data/assets/a.png"]);
        for (const path of ["data", "data/assets", `data/${box}`]) {
            expect(api.readWorkspaceDirectoryIfExists.mock.calls.filter(([called]) => called === path)).toHaveLength(1);
        }
        expect(api.downloadWorkspaceFile).not.toHaveBeenCalled();
        expect(api.downloadWorkspaceFileIfExists).toHaveBeenCalledTimes(1);
        expect(api.listNotebooks).toHaveBeenCalledTimes(1);
        expect(fetch).not.toHaveBeenCalled();
    });
});
