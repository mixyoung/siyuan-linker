import {
    downloadWorkspaceFile,
    downloadWorkspaceFileIfExists,
    isEncryptedNotebook,
    listNotebooks,
    readWorkspaceDirectoryIfExists,
    resolveAssetPath,
    type BlockAttrs,
    type BlockIdentityRow,
    type DocumentLocation,
    type TargetConnection,
    type WorkspaceDirectoryEntry,
} from "./siyuan-api";
import type { MirrorAssetReference, MirrorAssetSnapshot, MirrorDocumentSnapshot } from "./mirror-types";

const NODE_ID = /^\d{14}-[a-z0-9]{7}$/;
const fail = (message: string): never => { throw new Error(`Exact mirror resource: ${message}`); };
const skipName = (name: string) => name.startsWith(".") || ["node_modules", "dist", "target"].includes(name);

function safeSegments(path: string): string[] {
    const parts = path.split("/");
    if (!path || /[\\\x00-\x1f\x7f:?#]/.test(path) || parts.some((part) => !part || part === "." || part === "..")) {
        fail(`unsafe path ${path}`);
    }
    return parts;
}

interface ResourceLink {
    originalPath: string;
    relative: string;
    params: URLSearchParams;
    fragment: string;
    box?: string;
    dataPath?: string;
    annotation: string;
}

export function parseResourceLink(value: string, annotationReference = false): ResourceLink {
    const hash = value.indexOf("#");
    const fragment = hash < 0 ? "" : value.slice(hash);
    const withoutFragment = hash < 0 ? value : value.slice(0, hash);
    const query = withoutFragment.indexOf("?");
    const originalPath = query < 0 ? withoutFragment : withoutFragment.slice(0, query);
    let relative: string;
    try { relative = decodeURIComponent(originalPath.replace(/^\/?(?:data\/)?/, "")); }
    catch { return fail("invalid resource URL encoding"); }
    let annotation = "";
    if (annotationReference) {
        const separator = relative.toLowerCase().lastIndexOf(".pdf/");
        if (separator < 0) fail("unsupported file annotation reference");
        annotation = relative.slice(separator + 4);
        if (!/^\/[a-zA-Z0-9_-]+$/.test(annotation)) fail("unsafe PDF annotation identifier");
        relative = relative.slice(0, separator + 4);
    }
    safeSegments(relative);
    if (!relative.startsWith("assets/") || /%[0-9a-f]{2}/i.test(relative)) fail(`unsupported resource link ${value}`);
    if (/\.(?:html?|xhtml)$/i.test(relative)) fail("HTML resource bundles are unsupported");
    const rawQuery = query < 0 ? "" : withoutFragment.slice(query + 1);
    if (/%(?![0-9a-f]{2})/i.test(rawQuery) || /[\x00-\x1f\x7f]/.test(rawQuery)) fail("invalid resource query");
    const params = new URLSearchParams(rawQuery);
    const box = params.get("box") ?? undefined;
    const dataPath = params.get("dataPath") ?? undefined;
    if (params.getAll("box").length > 1 || params.getAll("dataPath").length > 1
        || box !== undefined && (!box || !NODE_ID.test(box)) || dataPath !== undefined && !dataPath || box && dataPath) {
        fail("ambiguous resource location parameters");
    }
    if (dataPath) safeSegments(dataPath);
    return { originalPath, relative, params, fragment, box, dataPath, annotation };
}

function isResource(value: string): boolean {
    return /^(?:\/?(?:data\/)?assets\/)/.test(value);
}

function htmlDecode(value: string): string {
    return value.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[0-9a-f]+);/gi, (entity) => {
        const named: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">" };
        if (entity.toLowerCase() in named) return named[entity.toLowerCase()];
        const hex = entity.toLowerCase().startsWith("&#x");
        const code = Number.parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fail("invalid HTML entity");
    });
}

const htmlEncode = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const metadataAttribute = (name: string) => name.startsWith("custom-data-assets") || name === "data-assets";

function mapMetadata(value: string, map: (link: string, annotation?: boolean) => string): string {
    const link = value.trim();
    if (!isResource(link)) return value;
    const mapped = map(link);
    return mapped === link ? value : value.replace(link, mapped);
}

// Work only on actual opening tags and quoted/unquoted attribute values.
// Escaped code examples and text outside tags are not functional references.
export function mapDomResources(dom: string, map: (link: string, annotation?: boolean) => string): string {
    return dom.replace(/<!--[\s\S]*?-->|<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>|<([a-z][\w:-]*)(?:\s+(?:[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?))*\s*\/?>/gi, (tag, tagName: string | undefined) => {
        if (tag.startsWith("<!--")) return tag;
        if (!tagName) return fail("script/style dependencies are unsupported");
        const attrs = new Map<string, string>();
        const attribute = /(\s+)([^\s"'<>/=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
        for (const match of tag.matchAll(attribute)) attrs.set(match[2].toLowerCase(), htmlDecode(match[4] ?? match[5] ?? match[6]));
        const type = (attrs.get("data-type") ?? "").split(/\s+/);
        if (type.includes("NodeWidget")) fail("widgets are unsupported dependencies");
        if (type.some((value) => ["NodeHTMLBlock", "NodeInlineHTML"].includes(value))) fail("HTML resource bundles are unsupported");
        return tag.replace(attribute, (full: string, space: string, name: string, equals: string, double: string | undefined, single: string | undefined, unquoted: string | undefined) => {
            const key = name.toLowerCase();
            const value = htmlDecode(double ?? single ?? unquoted ?? "");
            if (["srcset", "style", "data-src", "xlink:href"].includes(key) && /(?:^|[\s('"/])assets\//.test(value)
                || key === "href" && tagName.toLowerCase() === "link" && isResource(value)) {
                fail("unverified composite resource dependency");
            }
            const functional = key === "src" && ["img", "audio", "video", "source", "iframe", "embed"].includes(tagName.toLowerCase())
                || key === "poster" && tagName.toLowerCase() === "video"
                || key === "href" && tagName.toLowerCase() === "a"
                || key === "data-href" && type.includes("a")
                || key === "data-id" && type.includes("file-annotation-ref");
            if (functional && /^\/?(?:widgets|emojis|custom-emoji)\//i.test(value)) fail("widgets/custom emoji are unsupported dependencies");
            if (functional && ["src", "poster"].includes(key) && value && !isResource(value)
                && !/^(?:https?:|data:|\/\/)/i.test(value)) fail("unverified embedded resource location");
            const mapped = metadataAttribute(key) ? mapMetadata(value, map)
                : functional && isResource(value) ? map(value, type.includes("file-annotation-ref") && key === "data-id") : value;
            if (mapped === value) return full;
            const quote = double !== undefined ? '"' : single !== undefined ? "'" : '"';
            return `${space}${name}${equals}${quote}${htmlEncode(mapped)}${quote}`;
        });
    });
}

function standardEmojiIcon(value: string): boolean {
    if (/^[0-9a-f]{4,6}(?:-[0-9a-f]{4,6})*$/i.test(value)) {
        const points = value.split("-").map((part) => Number.parseInt(part, 16));
        return points.every((point) => point <= 0x10ffff) && /\p{Emoji}/u.test(String.fromCodePoint(...points));
    }
    return /\p{Emoji}/u.test(value) && /^[\p{Emoji}\p{Emoji_Component}]+$/u.test(value);
}

export function mapResourceAttrs(attrs: BlockAttrs, map: (link: string, annotation?: boolean) => string): BlockAttrs {
    return Object.fromEntries(Object.entries(attrs).map(([name, value]) => {
        if (name === "icon" && value && !/^https?:\/\//i.test(value) && !value.startsWith("api/icon/") && !standardEmojiIcon(value)) {
            fail("custom emoji document icons are unsupported dependencies");
        }
        if (["icon", "title-img"].includes(name) && /(?:^|\/)(?:emojis|custom-emoji)\//i.test(value)) fail("custom emoji are unsupported dependencies");
        return [name, metadataAttribute(name) ? mapMetadata(value, map)
            : ["icon", "title-img"].includes(name) && isResource(value) ? map(value) : value];
    }));
}

export function mapResourceIal(ial: string, map: (link: string, annotation?: boolean) => string): string {
    return ial.replace(/([\w-]+)="([^"]*)"/g, (full, name: string, value: string) => {
        if (!metadataAttribute(name)) return full;
        const mapped = mapMetadata(htmlDecode(value), map);
        return mapped === htmlDecode(value) ? full : `${name}="${htmlEncode(mapped)}"`;
    });
}

export class MirrorAssetAccess {
    private directories = new Map<string, Promise<WorkspaceDirectoryEntry[] | null>>();
    private encrypted = new Map<string, Promise<boolean>>();
    private notebooks?: Promise<Set<string>>;
    constructor(
        readonly target?: TargetConnection,
        readonly allowedNotebookIds?: ReadonlySet<string>,
        readonly canonicalNotebook: (id: string) => string = (id) => id,
    ) {}

    invalidateDirectories(): void { this.directories.clear(); }

    directory(path: string): Promise<WorkspaceDirectoryEntry[] | null> {
        if (!this.directories.has(path)) this.directories.set(path, readWorkspaceDirectoryIfExists(path, this.target));
        return this.directories.get(path)!;
    }

    private notebookIds(): Promise<Set<string>> {
        this.notebooks ??= listNotebooks(this.target).then((notebooks) => new Set(notebooks.map((notebook) => notebook.id)));
        return this.notebooks;
    }

    async notebookIsEncrypted(id: string): Promise<boolean> {
        if (!this.encrypted.has(id)) this.encrypted.set(id, isEncryptedNotebook(id, this.target));
        return this.encrypted.get(id)!;
    }

    physicalPath(path: string, location: DocumentLocation): { notebookId?: string; relative: string } {
        const parts = safeSegments(path);
        if (/\.(?:html?|xhtml)$/i.test(path)) fail("HTML resource bundles are unsupported");
        if (parts[0] !== "data") fail("resource is outside workspace data");
        if (parts[1] === "assets" && parts.length > 2) return { relative: parts.slice(1).join("/") };
        const notebookId = parts[1];
        if (!(this.allowedNotebookIds ?? new Set([location.notebookId])).has(notebookId)) fail(`resource notebook ${notebookId} is outside the allowed scope`);
        const assetIndex = parts.indexOf("assets", 2);
        if (assetIndex < 2 || assetIndex === parts.length - 1 || parts.slice(2, assetIndex).some((part) => !NODE_ID.test(part))) {
            fail("unsupported notebook/document-local resource path");
        }
        return { notebookId, relative: parts.slice(2).join("/") };
    }

    logicalPath(path: string, location: DocumentLocation): string {
        const physical = this.physicalPath(path, location);
        return physical.notebookId
            ? `data/${physical.notebookId === location.notebookId ? "@notebook" : `@notebook:${this.canonicalNotebook(physical.notebookId)}`}/${physical.relative}`
            : path;
    }

    async checkFile(path: string, location: DocumentLocation, optional = false): Promise<boolean> {
        const physical = this.physicalPath(path, location);
        if (physical.notebookId && !(await this.notebookIds()).has(physical.notebookId)) fail(`resource path does not belong to a registered notebook: ${path}`);
        if (physical.notebookId && await this.notebookIsEncrypted(physical.notebookId)) fail("encrypted resource notebooks are unsupported");
        const parts = path.split("/");
        for (let index = 1; index < parts.length; index += 1) {
            const parent = parts.slice(0, index).join("/");
            const entries = await this.directory(parent);
            const matches = entries?.filter((entry) => entry.name.toLowerCase() === parts[index].toLowerCase()) ?? [];
            if (matches.length > 1 || matches.length === 1 && matches[0].name !== parts[index]) fail(`case-ambiguous resource path ${path}`);
            const entry = matches[0];
            if (!entry) {
                if (!optional || index === 1 && physical.notebookId) fail(`physical resource path is missing: ${path}`);
                return false;
            }
            if (entry.isSymlink) fail(`symbolic link in resource path ${path}`);
            if (index < parts.length - 1 && !entry.isDir) fail(`resource parent is not a directory: ${path}`);
            if (index === parts.length - 1 && entry.isDir) fail(`directory resource bundles are unsupported: ${path}`);
        }
        return true;
    }

    async resolve(link: string, location: DocumentLocation): Promise<string> {
        const parsed = parseResourceLink(link);
        let path: string;
        if (parsed.dataPath) {
            // resolveAssetPath ignores dataPath. Native /assets uses the exact
            // data-relative path; prove it with raw directory/file contracts.
            path = `data/${parsed.dataPath}`;
        } else {
            const nativeLink = `${parsed.relative}${parsed.box ? `?box=${parsed.box}` : ""}`;
            const absolute = (await resolveAssetPath(nativeLink, this.target)).replace(/\\/g, "/");
            if (!/^(?:\/|[a-z]:\/)/i.test(absolute) || /[\x00-\x1f\x7f]/.test(absolute)) fail("native resolver returned a non-absolute physical path");
            const index = absolute.lastIndexOf("/data/");
            if (index < 0) fail("native resolver returned a path outside data");
            path = absolute.slice(index + 1);
            if (!path.endsWith(`/${parsed.relative}`)) fail("native resolver returned a different resource binding");
            if (parsed.box && path !== `data/${parsed.box}/${parsed.relative}`) fail("box-qualified link resolved outside its declared assets root");
        }
        this.physicalPath(path, location);
        await this.checkFile(path, location);
        return path;
    }

    // One read of each directory per batch. Only matching names are recorded;
    // notebook document contents, system directories and plugin data are not read.
    async namespace(relativeNames: ReadonlySet<string>): Promise<Map<string, string[]>> {
        const result = new Map<string, string[]>();
        if (!relativeNames.size) return result;
        const wanted = [...relativeNames].map((name) => name.toLowerCase());
        const record = (path: string, entry: WorkspaceDirectoryEntry) => {
            for (const name of wanted) {
                if (!path.toLowerCase().endsWith(`/${name}`)) continue;
                if (entry.isSymlink || entry.isDir) fail(`unverified same-name resource ${path}`);
                const paths = result.get(name) ?? [];
                paths.push(path);
                result.set(name, paths);
            }
        };
        const data = await this.directory("data");
        if (!data) fail("cannot enumerate target data directory");
        const globalRoot = data.find((entry) => entry.name.toLowerCase() === "assets");
        if (globalRoot?.isSymlink || globalRoot && (!globalRoot.isDir || globalRoot.name !== "assets")) fail("unsafe target global assets root");
        // Global resolution checks only the requested data/assets paths.
        for (const name of relativeNames) {
            let parent = "data";
            for (const part of name.split("/")) {
                const entries = await this.directory(parent);
                const match = entries?.find((entry) => entry.name.toLowerCase() === part.toLowerCase());
                if (!match) break;
                const path = `${parent}/${match.name}`;
                if (match.isSymlink) fail(`symbolic link in target resource namespace ${path}`);
                record(path, match);
                if (!match.isDir) break;
                parent = path;
            }
        }
        const notebooks = await this.notebookIds();
        const queue: string[] = [];
        for (const notebookId of notebooks) {
            if (await this.notebookIsEncrypted(notebookId)) continue;
            const root = data.find((entry) => entry.name === notebookId);
            if (!root || !root.isDir || root.isSymlink) fail(`cannot safely enumerate target notebook ${notebookId}`);
            queue.push(`data/${notebookId}`);
        }
        const visited = new Set<string>();
        while (queue.length) {
            const parent = queue.pop()!;
            if (visited.has(parent)) fail("cyclic target resource namespace");
            visited.add(parent);
            const entries = await this.directory(parent);
            if (!entries) fail(`target namespace changed while reading ${parent}`);
            for (const entry of entries) {
                if (skipName(entry.name)) continue;
                const path = `${parent}/${entry.name}`;
                if (entry.isSymlink && entry.isDir) fail(`unverified directory link in target namespace ${path}`);
                record(path, entry);
                if (entry.isDir) queue.push(path);
            }
        }
        return result;
    }
}

function resourceContextMapper(location: DocumentLocation, access: MirrorAssetAccess, mapNotebook?: (id: string) => string) {
    return (value: string, annotation = false): string => {
        const parsed = parseResourceLink(value, annotation);
        if (!parsed.box && !parsed.dataPath) return value;
        if (parsed.box) {
            access.physicalPath(`data/${parsed.box}/${parsed.relative}`, location);
            parsed.params.set("box", mapNotebook ? mapNotebook(parsed.box)
                : parsed.box === location.notebookId ? "@notebook" : `@notebook:${access.canonicalNotebook(parsed.box)}`);
        }
        if (parsed.dataPath) {
            const path = `data/${parsed.dataPath}`;
            const physical = access.physicalPath(path, location);
            parsed.params.set("dataPath", mapNotebook && physical.notebookId
                ? `${mapNotebook(physical.notebookId)}/${physical.relative}`
                : mapNotebook ? parsed.dataPath : access.logicalPath(path, location).slice(5));
        }
        parsed.params.sort();
        return `${parsed.originalPath}?${parsed.params.toString()}${parsed.fragment}`;
    };
}

export function logicalResourceMapper(location: DocumentLocation, access: MirrorAssetAccess) {
    return resourceContextMapper(location, access);
}

export function mappedResourceMapper(location: DocumentLocation, access: MirrorAssetAccess, mapNotebook: (id: string) => string) {
    return resourceContextMapper(location, access, mapNotebook);
}

export function mapAssetPhysicalPath(path: string, mapNotebook: (id: string) => string): string {
    const parts = path.split("/");
    return parts[1] === "assets" ? path : `data/${mapNotebook(parts[1])}/${parts.slice(2).join("/")}`;
}

export async function collectMirrorAssets(
    location: DocumentLocation,
    dom: string,
    attrs: BlockAttrs,
    rows: BlockIdentityRow[],
    declaredLinks: string[],
    access: MirrorAssetAccess,
    hash: (value: Blob) => Promise<string>,
): Promise<{ assets: MirrorAssetSnapshot[]; references: MirrorAssetReference[]; legacyAssets?: Array<{ path: string; sha256: string }> }> {
    const links = new Set(declaredLinks);
    const collect = (link: string, annotation = false) => {
        const parsed = parseResourceLink(link, annotation);
        links.add(annotation ? `${parsed.originalPath.slice(0, parsed.originalPath.lastIndexOf("/"))}${parsed.params.size ? `?${parsed.params.toString()}` : ""}${parsed.fragment}` : link);
        return link;
    };
    mapDomResources(dom, collect);
    mapResourceAttrs(attrs, collect);
    for (const row of rows) mapResourceIal(row.ial, collect);
    const files = new Map<string, MirrorAssetSnapshot>();
    const references: MirrorAssetReference[] = [];
    for (const link of [...links].sort()) {
        const path = await access.resolve(link, location);
        if (!files.has(path)) {
            const content = await downloadWorkspaceFile(path, access.target);
            files.set(path, { path, content, sha256: await hash(content), logicalPath: access.logicalPath(path, location), kind: "file" });
        }
        const pdf = /\.pdf$/i.test(path);
        references.push({ link, path, pdf });
        if (pdf && !files.has(`${path}.sya`)) {
            const sidecarPath = `${path}.sya`;
            await access.checkFile(sidecarPath, location, true);
            const content = await downloadWorkspaceFileIfExists(sidecarPath, access.target);
            if (content) files.set(sidecarPath, {
                path: sidecarPath, content, sha256: await hash(content), logicalPath: access.logicalPath(sidecarPath, location), kind: "pdf-annotation",
            });
        }
    }
    let legacyAssets: Array<{ path: string; sha256: string }> | undefined = [];
    for (const link of declaredLinks) {
        const parsed = parseResourceLink(link);
        const reference = references.find((item) => item.link === link)!;
        if (parsed.box || parsed.dataPath || reference.path !== `data/${parsed.relative}`) { legacyAssets = undefined; break; }
        legacyAssets.push({ path: reference.path, sha256: files.get(reference.path)!.sha256 });
    }
    if (legacyAssets) legacyAssets = [...new Map(legacyAssets.map((asset) => [asset.path, asset])).values()];
    return { assets: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)), references, legacyAssets };
}

export async function preflightMirrorAssets(
    snapshots: MirrorDocumentSnapshot[],
    sourceAccess: MirrorAssetAccess,
    destinationAccess: MirrorAssetAccess,
    mapNotebook: (id: string) => string,
    hash: (value: Blob) => Promise<string>,
): Promise<Map<string, { content: Blob; sha256: string; location: DocumentLocation }>> {
    const planned = new Map<string, { content: Blob; sha256: string; location: DocumentLocation }>();
    const names = new Set<string>();
    const namePaths = new Map<string, Set<string>>();
    const pdfSidecars = new Set<string>();
    for (const snapshot of snapshots) {
        const location = { notebookId: mapNotebook(snapshot.notebookId), path: mapAssetPhysicalPath(snapshot.path, mapNotebook) };
        for (const asset of snapshot.assets) {
            sourceAccess.physicalPath(asset.path, snapshot);
            const path = mapAssetPhysicalPath(asset.path, mapNotebook);
            destinationAccess.physicalPath(path, location);
            const previous = planned.get(path);
            if (previous && previous.sha256 !== asset.sha256) fail(`source asset hash conflict: ${path}`);
            planned.set(path, { content: asset.content, sha256: asset.sha256, location });
            const parts = asset.path.split("/");
            const name = parts.slice(parts.indexOf("assets", 1)).join("/");
            names.add(name);
            const paths = namePaths.get(name.toLowerCase()) ?? new Set<string>();
            paths.add(path);
            namePaths.set(name.toLowerCase(), paths);
        }
        for (const reference of snapshot.assetReferences ?? []) if (reference.pdf) pdfSidecars.add(`${mapAssetPhysicalPath(reference.path, mapNotebook)}.sya`);
    }
    const namespace = await destinationAccess.namespace(names);
    for (const [name, paths] of namePaths) {
        if (paths.size > 1) fail(`same-name planned resources would shadow each other: ${name}`);
        for (const path of namespace.get(name) ?? []) if (!paths.has(path)) fail(`same-name target resource would shadow another binding: ${path}`);
    }
    const toCreate = new Map<string, { content: Blob; sha256: string; location: DocumentLocation }>();
    for (const [path, asset] of planned) {
        await destinationAccess.checkFile(path, asset.location, true);
        const existing = await downloadWorkspaceFileIfExists(path, destinationAccess.target);
        if (!existing) toCreate.set(path, asset);
        else if (await hash(existing) !== asset.sha256) fail(`destination asset hash conflict: ${path}`);
    }
    for (const path of pdfSidecars) {
        if (planned.has(path)) continue;
        const snapshot = snapshots.find((item) => (item.assetReferences ?? []).some((ref) => `${mapAssetPhysicalPath(ref.path, mapNotebook)}.sya` === path))!;
        const location = { notebookId: mapNotebook(snapshot.notebookId), path: mapAssetPhysicalPath(snapshot.path, mapNotebook) };
        await destinationAccess.checkFile(path, location, true);
        if (await downloadWorkspaceFileIfExists(path, destinationAccess.target)) fail(`destination has extra PDF annotations: ${path}`);
    }
    return toCreate;
}

export function assertMappedAssetPlacement(source: MirrorDocumentSnapshot, destination: MirrorDocumentSnapshot, mapNotebook: (id: string) => string): void {
    const expected = source.assets.map((asset) => `${mapAssetPhysicalPath(asset.path, mapNotebook)}:${asset.sha256}`).sort();
    const actual = destination.assets.map((asset) => `${asset.path}:${asset.sha256}`).sort();
    if (JSON.stringify(expected) !== JSON.stringify(actual)) fail(`final physical resource placement differs for ${source.documentId}`);
}
