import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    ancestorEntries,
    buildLogicalPath,
    collectDescendantIds,
    getDocumentTreeIds,
    DocumentScopeAdapter,
    NotebookScopeAdapter,
    WorkspaceScopeAdapter,
} from "../src/sync-adapters";
import type { TargetConnection } from "../src/siyuan-api";

type DocRow = { id: string; parent_id: string; root_id: string; box: string; path: string; hpath: string };
const documentRow = (id: string, path = `/${id}.sy`): DocRow => ({
    id, parent_id: "", root_id: id, box: "nb-1", path, hpath: "/Doc",
});

const api = vi.hoisted(() => ({
    getDocumentLocation: vi.fn(async (docId: string) => ({
        notebookId: "nb-1",
        path: `data/nb-1/${docId}.sy`,
    })),
    getHPathByID: vi.fn(async () => "/Doc"),
    getBlockDOM: vi.fn(async () => '<div data-node-id="20260904120000-doc0001">Hello</div>'),
    getBlockAttrs: vi.fn(async () => ({ title: "Doc 1" })),
    getBlockIdentityRows: vi.fn(async () => [
        { id: "20260904120000-doc0001", parent_id: "", root_id: "20260904120000-doc0001", box: "nb-1", path: "/20260904120000-doc0001.sy", hpath: "/Doc", type: "d", subtype: "", ial: "" },
    ]),
    getDocumentAssets: vi.fn(async () => []),
    listNotebooks: vi.fn(async () => [{ id: "nb-1", name: "Notebook 1" }]),
    readonlySql: vi.fn(async (_statement: string, _target?: TargetConnection): Promise<Array<Record<string, unknown>>> => []),
    downloadWorkspaceFile: vi.fn(async () => new Blob([""])),
    downloadWorkspaceFileIfExists: vi.fn(async () => null),
    readWorkspaceIdentity: vi.fn(async () => ({ schemaVersion: 1, workspaceId: "ws-1", createdAt: "2026-09-07" })),
    inspectMirrorPair: vi.fn(async () => ({
        state: "ready",
        valid: true,
        reasons: [],
        sourceIdentity: { schemaVersion: 1, workspaceId: "ws-1", createdAt: "2026-09-07" },
        destinationIdentity: { schemaVersion: 1, workspaceId: "ws-2", createdAt: "2026-09-07" },
        sourceRecord: { pairId: "p1", localWorkspaceId: "ws-1", peerWorkspaceId: "ws-2", notebookIds: ["nb-1"], baselines: {} },
        destinationRecord: { pairId: "p1", localWorkspaceId: "ws-2", peerWorkspaceId: "ws-1", notebookIds: ["nb-1"], baselines: {} },
        allowedNotebookIds: ["nb-1"],
        pending: false,
    })),
}));

vi.mock("../src/siyuan-api", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/siyuan-api")>();
    return {
        ...actual,
        ...api,
    };
});

function mockNotebookRows(sourceRows: DocRow[], destinationRows = sourceRows, pageSize = 512) {
    api.readonlySql.mockImplementation(async (statement, target) => {
        const notebookId = /box = '([^']+)'/.exec(statement)?.[1];
        const rows = (target ? destinationRows : sourceRows)
            .filter((row) => row.box === notebookId)
            .sort((left, right) => left.id.localeCompare(right.id));
        if (statement.includes("COUNT(*)")) return [{ count: rows.length }];
        const cursor = /id > '([^']+)'/.exec(statement)?.[1] ?? "";
        const limit = Number(/LIMIT (\d+)/.exec(statement)?.[1] ?? 64);
        return rows.filter((row) => row.id > cursor).slice(0, Math.min(limit, pageSize));
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    mockNotebookRows([]);
    api.getDocumentLocation.mockImplementation(async (docId: string) => ({ notebookId: "nb-1", path: `data/nb-1/${docId}.sy` }));
    api.getBlockDOM.mockImplementation(async (docId: string) => `<div data-node-id="${docId}">Hello</div>`);
    api.getBlockIdentityRows.mockImplementation(async (docId: string) => [
        { ...documentRow(docId), type: "d", subtype: "", ial: "" },
    ]);
});

describe("sync adapters utilities", () => {
    it("buildLogicalPath extracts relative path correctly", () => {
        expect(buildLogicalPath("nb-1", "data/nb-1/doc-1.sy")).toBe("doc-1.sy");
        expect(buildLogicalPath("nb-1", "data/nb-1/parent.sy/child.sy")).toBe("parent.sy/child.sy");
        expect(buildLogicalPath("nb-1", "/parent.sy/child.sy")).toBe("parent.sy/child.sy");
        expect(buildLogicalPath("nb-1", "doc.sy")).toBe("doc.sy");
    });

    it("ancestorEntries parses path hierarchy accurately", () => {
        const p1 = "20260904120000-parent1";
        const p2 = "20260904120000-parent2";
        const c1 = "20260904120000-child01";
        const entries = ancestorEntries(`data/nb-1/${p1}.sy/${p2}.sy/${c1}.sy`);
        expect(entries).toHaveLength(3);
        expect(entries[0]).toEqual({
            documentId: p1,
            path: `data/nb-1/${p1}.sy`,
            parentId: "",
            depth: 0,
        });
        expect(entries[1]).toEqual({
            documentId: p2,
            path: `data/nb-1/${p1}.sy/${p2}.sy`,
            parentId: p1,
            depth: 1,
        });
        expect(entries[2]).toEqual({
            documentId: c1,
            path: `data/nb-1/${p1}.sy/${p2}.sy/${c1}.sy`,
            parentId: p2,
            depth: 2,
        });
    });

    describe("collectDescendantIds", () => {
        const root = "20261004233450-root001";
        const child = "20261004233450-child01";
        const sibling = "20261004233450-child02";
        const grandchild = "20261004233450-grand01";
        const other = "20261004233450-other01";
        const row = (id: string, path: string, box = "nb-1") => ({
            id, parent_id: "", root_id: id, box, path, hpath: "/Same title",
        });

        it("collects children and grandchildren from real document paths with empty parent_id", () => {
            const rows = [
                row(root, `/${root}.sy`),
                row(child, `/${root}/${child}.sy`),
                row(sibling, `/${root}/${sibling}.sy`),
                row(grandchild, `/${root}/${child}/${grandchild}.sy`),
                row(other, `/${other}.sy`),
            ];
            expect(collectDescendantIds(root, rows)).toEqual([child, sibling, grandchild]);
        });

        it("uses the full root path and notebook, not titles or block parent_id", () => {
            const rows = [
                row(other, `/${other}.sy`),
                row(root, `/${other}/${root}.sy`),
                row(child, `/${other}/${root}/${child}.sy`),
                row(grandchild, `/${other}/${root}/${child}/${grandchild}.sy`),
                { ...row(sibling, `/${other}/${sibling}.sy`), parent_id: root },
                row("20261004233450-other02", `/${root}/20261004233450-other02.sy`),
                row("20261004233450-other03", `/${other}/${root}/20261004233450-other03.sy`, "nb-2"),
            ];
            expect(collectDescendantIds(root, rows)).toEqual([child, grandchild]);
        });

        it("orders parents before descendants and deduplicates unordered input", () => {
            const rows = [
                row(grandchild, `/${root}/${child}/${grandchild}.sy`),
                row(sibling, `/${root}/${sibling}.sy`),
                row(root, `/${root}.sy`),
                row(child, `/${root}/${child}.sy`),
                row(child, `/${root}/${child}.sy`),
            ];
            expect(collectDescendantIds(root, rows)).toEqual([child, sibling, grandchild]);
        });

        it("returns no descendants for an indexed leaf document", () => {
            expect(collectDescendantIds(root, [row(root, `/${root}.sy`)])).toEqual([]);
        });

        it("rejects a missing or ambiguous root rather than silently returning an empty tree", () => {
            expect(() => collectDescendantIds(root, [])).toThrow(/root document/i);
            const rootRow = row(root, `/${root}.sy`);
            expect(() => collectDescendantIds(root, [rootRow, { ...rootRow, box: "nb-2" }]))
                .toThrow(/root document/i);
        });

        it("rejects unusable document paths rather than omitting unknown descendants", () => {
            expect(() => collectDescendantIds(root, [row(root, `/${root}.sy`), row(child, "")]))
                .toThrow(/document path/i);
            expect(() => collectDescendantIds(root, [row(root, `/${root}.sy`), row(child, `/${root}/${other}.sy`)]))
                .toThrow(/document path/i);
        });
    });
});

describe("getDocumentTreeIds", () => {
    const root = "20261004233450-root001";
    const child = "20261004233450-child01";
    const grandchild = "20261004233450-grand01";
    const tree = [
        documentRow(root),
        documentRow(child, `/${root}/${child}.sy`),
        documentRow(grandchild, `/${root}/${child}/${grandchild}.sy`),
    ];

    it("returns the current document and its full path-based subtree", async () => {
        mockNotebookRows(tree);
        await expect(getDocumentTreeIds(root)).resolves.toEqual([root, child, grandchild]);
    });

    it("reads every page beyond the kernel's default search limit, including short pages", async () => {
        const children = Array.from({ length: 130 }, (_, index) => {
            const id = `20261004233450-${String(index).padStart(7, "0")}`;
            return documentRow(id, `/${root}/${id}.sy`);
        });
        mockNotebookRows([documentRow(root), ...children], undefined, 64);

        await expect(getDocumentTreeIds(root)).resolves.toEqual([root, ...children.map((row) => row.id)]);
        const statements = api.readonlySql.mock.calls.map(([statement]) => statement);
        const pages = statements.filter((statement) => !statement.includes("COUNT(*)"));
        expect(pages).toHaveLength(4);
        expect(pages.every((statement) => statement.includes("ORDER BY id LIMIT 512"))).toBe(true);
        expect(pages.slice(1).every((statement) => statement.includes("AND id > '"))).toBe(true);
        expect(statements.filter((statement) => statement.includes("COUNT(*)"))).toHaveLength(2);
    });

    it("preserves the endpoint for location and every enumeration query", async () => {
        const remote = { url: "https://remote" };
        mockNotebookRows([], tree);
        await expect(getDocumentTreeIds(root, remote)).resolves.toEqual([root, child, grandchild]);
        expect(api.getDocumentLocation).toHaveBeenCalledWith(root, remote);
        expect(api.readonlySql.mock.calls.every(([, target]) => target === remote)).toBe(true);
    });

    it("rejects an unsafe notebook ID before issuing SQL", async () => {
        api.getDocumentLocation.mockResolvedValueOnce({ notebookId: "bad'notebook", path: `data/bad/${root}.sy` });
        await expect(getDocumentTreeIds(root)).rejects.toThrow(/Invalid notebook ID/);
        expect(api.readonlySql).not.toHaveBeenCalled();
    });

    it("rejects missing roots and roots moved since the location lookup", async () => {
        mockNotebookRows([]);
        await expect(getDocumentTreeIds(root)).rejects.toThrow(/root document.*missing/i);
        mockNotebookRows([documentRow(root, `/${child}/${root}.sy`)]);
        await expect(getDocumentTreeIds(root)).rejects.toThrow(/moved during enumeration/);
    });

    it("propagates a later page failure rather than returning the partial tree", async () => {
        api.readonlySql.mockImplementation(async (statement) => {
            if (statement.includes("COUNT(*)")) return [{ count: 2 }];
            if (statement.includes("id >")) throw new Error("second page unavailable");
            return [documentRow(root)];
        });
        await expect(getDocumentTreeIds(root)).rejects.toThrow("second page unavailable");
    });

    it("rejects pagination that does not advance", async () => {
        api.readonlySql.mockImplementation(async (statement) =>
            statement.includes("COUNT(*)") ? [{ count: 2 }] : [documentRow(root)]);
        await expect(getDocumentTreeIds(root)).rejects.toThrow(/pagination did not advance/);
    });

    it("rejects count drift and incomplete indexes", async () => {
        let countCalls = 0;
        api.readonlySql.mockImplementation(async (statement) => {
            if (statement.includes("COUNT(*)")) return [{ count: ++countCalls }];
            return statement.includes("id >") ? [] : [documentRow(root)];
        });
        await expect(getDocumentTreeIds(root)).rejects.toThrow(/document count changed/);

        api.readonlySql.mockImplementation(async (statement) => {
            if (statement.includes("COUNT(*)")) return [{ count: 2 }];
            return statement.includes("id >") ? [] : [documentRow(root)];
        });
        await expect(getDocumentTreeIds(root)).rejects.toThrow(/index is incomplete/);
    });

    it("rejects malformed counts and document rows", async () => {
        api.readonlySql.mockResolvedValueOnce([{ count: null }]);
        await expect(getDocumentTreeIds(root)).rejects.toThrow(/invalid document count/);
        mockNotebookRows([{ ...documentRow(root), root_id: child }]);
        await expect(getDocumentTreeIds(root)).rejects.toThrow(/invalid document row/);
    });
});

describe("DocumentScopeAdapter", () => {
    it("captures document root and its ancestors", async () => {
        const docId = "20260904120000-doc0001";
        const adapter = new DocumentScopeAdapter(
            undefined,
            { url: "http://remote" },
            [{ documentId: docId, includeDescendants: false }],
        );

        const snapshot = await adapter.captureSource();
        expect(snapshot.scope).toBe("document");
        expect(snapshot.items.has(docId)).toBe(true);
        const item = snapshot.items.get(docId)!;
        expect(item.logicalPath).toBe(`${docId}.sy`);
    });

    it("enumerates the destination independently, including destination-only descendants (E1)", async () => {
        const rootId = "20260904120000-doc0001";
        const localChild = "20260904120000-child01";
        const destOnlyId = "20260904120000-chld002";
        const remote = { url: "http://remote" };

        const sourceRows = [documentRow(rootId), documentRow(localChild, `/${rootId}/${localChild}.sy`)];
        const destinationRows = [...sourceRows, documentRow(destOnlyId, `/${rootId}/${destOnlyId}.sy`)];
        mockNotebookRows(sourceRows, destinationRows);
        api.getDocumentLocation.mockImplementation(async (docId: string) => ({
            notebookId: "nb-1",
            path: `data/nb-1${destinationRows.find((row) => row.id === docId)!.path}`,
        }));

        const adapter = new DocumentScopeAdapter(
            undefined,
            remote,
            [{ documentId: rootId, includeDescendants: true }],
        );
        await adapter.captureSource();
        const destination = await adapter.captureDestination();

        // Destination-only descendants must be visible to the planner even
        // though they do not exist on the source end.
        expect(destination.items.has(rootId)).toBe(true);
        expect(destination.items.has(localChild)).toBe(true);
        expect(destination.items.has(destOnlyId)).toBe(true);
    });

    it("propagates enumeration SQL failures instead of treating them as empty (E5)", async () => {
        const rootId = "20260904120000-doc0001";
        const remote = { url: "http://remote" };
        api.readonlySql.mockRejectedValueOnce(new Error("kernel SQL unavailable"));

        const adapter = new DocumentScopeAdapter(
            undefined,
            remote,
            [{ documentId: rootId, includeDescendants: true }],
        );
        await expect(adapter.captureSource()).rejects.toThrow("kernel SQL unavailable");
    });
});
