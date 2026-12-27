import { beforeEach, describe, expect, it, vi } from "vitest";
import SiYuanLinker from "../src/index";

const ui = vi.hoisted(() => ({
    menuItems: [] as Array<{ label: string; click: () => void }>,
    showMessage: vi.fn(),
}));
const api = vi.hoisted(() => ({
    getDocumentLocation: vi.fn(),
    readonlySql: vi.fn(),
    transferDocuments: vi.fn(),
}));

vi.mock("siyuan", async (importOriginal) => ({
    ...await importOriginal<typeof import("siyuan")>(),
    showMessage: ui.showMessage,
    confirm: vi.fn(),
    Dialog: class {},
    Menu: class {
        addItem(item: { label: string; click: () => void }) { ui.menuItems.push(item); }
        open() {}
    },
}));
vi.mock("../src/app.vue", () => ({ default: {} }));
vi.mock("../src/index.scss", () => ({}));
vi.mock("../src/siyuan-api", async (importOriginal) => ({
    ...await importOriginal<typeof import("../src/siyuan-api")>(),
    getDocumentLocation: api.getDocumentLocation,
    readonlySql: api.readonlySql,
}));
vi.mock("../src/transfer-service", () => ({
    transferDocuments: api.transferDocuments,
    transferAllData: vi.fn(),
}));

type TransferHarness = {
    openTransferMenu(): void;
    runSingleTransfer(includeDescendants: boolean): Promise<void>;
    ensureExactModeReady(): Promise<boolean>;
    confirmSelectiveTransferScope(): Promise<boolean>;
    getTargetConnection(): { url: string };
    getCurrentTransferMode(): string;
    refreshPairingStatus(): Promise<void>;
    showTransferResult(title: string, warnings: string[], fallback: string): void;
};

const root = "20261004233450-root001";
const child = "20261004233450-child01";
const grandchild = "20261004233450-grand01";
const remote = { url: "https://remote.example" };
const messages = {
    transferCurrentNote: "current note",
    transferCurrentNoteTree: "current note and all descendants",
    descendantsEnumerateFailed: "enumeration failed; transfer cancelled",
    transferring: "transferring",
    transferCompleted: "completed",
    singleTransfer: "single transfer",
};
const documentRow = (id: string, path = `/${id}.sy`) => ({
    id, parent_id: "", root_id: id, box: "nb-1", path, hpath: "/Doc",
});
const tree = [
    documentRow(root),
    documentRow(child, `/${root}/${child}.sy`),
    documentRow(grandchild, `/${root}/${child}/${grandchild}.sy`),
];

function mockRows(rows: ReturnType<typeof documentRow>[], count = rows.length) {
    api.readonlySql.mockImplementation(async (statement: string) => {
        if (statement.includes("COUNT(*)")) return [{ count }];
        const cursor = /id > '([^']+)'/.exec(statement)?.[1] ?? "";
        return [...rows].sort((left, right) => left.id.localeCompare(right.id)).filter((row) => row.id > cursor);
    });
}

let handler: TransferHarness;
beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    ui.menuItems.length = 0;
    api.getDocumentLocation.mockReset().mockResolvedValue({ notebookId: "nb-1", path: `data/nb-1/${root}.sy` });
    api.readonlySql.mockReset();
    mockRows(tree);
    api.transferDocuments.mockReset().mockResolvedValue({ count: 3, warnings: [] });

    const plugin = new SiYuanLinker({} as ConstructorParameters<typeof SiYuanLinker>[0]);
    Object.assign(plugin, { currentDocId: root, i18n: messages });
    handler = plugin as unknown as TransferHarness;
    vi.spyOn(handler, "ensureExactModeReady").mockResolvedValue(true);
    vi.spyOn(handler, "confirmSelectiveTransferScope").mockResolvedValue(true);
    vi.spyOn(handler, "getTargetConnection").mockReturnValue(remote);
    vi.spyOn(handler, "getCurrentTransferMode").mockReturnValue("preserve-ids");
    vi.spyOn(handler, "refreshPairingStatus").mockResolvedValue(undefined);
    vi.spyOn(handler, "showTransferResult").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

function expectCancelled() {
    expect(api.transferDocuments).not.toHaveBeenCalled();
    expect(handler.showTransferResult).not.toHaveBeenCalled();
    expect(ui.showMessage).toHaveBeenCalledWith(messages.descendantsEnumerateFailed, -1, "error");
    expect(handler.refreshPairingStatus).toHaveBeenCalledOnce();
}

describe("plugin current-document transfer entry", () => {
    it("the tree menu callback transfers parent, child, and grandchild enumerated by path", async () => {
        const run = vi.spyOn(handler, "runSingleTransfer");
        handler.openTransferMenu();
        const item = ui.menuItems.find((entry) => entry.label === messages.transferCurrentNoteTree)!;
        item.click();
        await run.mock.results[0].value;

        expect(run).toHaveBeenCalledWith(true);
        expect(api.transferDocuments).toHaveBeenCalledOnce();
        expect(api.transferDocuments).toHaveBeenCalledWith([root, child, grandchild], "preserve-ids", undefined, remote, undefined);
        expect(handler.showTransferResult).toHaveBeenCalledWith(messages.transferCompleted, [], messages.singleTransfer);
    });

    it("the current-note-only action does not enumerate or include descendants", async () => {
        await handler.runSingleTransfer(false);
        expect(api.getDocumentLocation).not.toHaveBeenCalled();
        expect(api.readonlySql).not.toHaveBeenCalled();
        expect(api.transferDocuments).toHaveBeenCalledWith([root], "preserve-ids", undefined, remote, undefined);
    });

    it("allows an indexed leaf document in tree mode", async () => {
        mockRows([documentRow(root)]);
        await handler.runSingleTransfer(true);
        expect(api.transferDocuments).toHaveBeenCalledWith([root], "preserve-ids", undefined, remote, undefined);
        expect(handler.showTransferResult).toHaveBeenCalledOnce();
    });

    it("cancels the whole transfer on a SQL failure", async () => {
        api.readonlySql.mockRejectedValueOnce(new Error("SQL unavailable"));
        await handler.runSingleTransfer(true);
        expectCancelled();
    });

    it("cancels the whole transfer on a later page failure", async () => {
        api.readonlySql.mockImplementation(async (statement: string) => {
            if (statement.includes("COUNT(*)")) return [{ count: 3 }];
            if (statement.includes("id >")) throw new Error("later page unavailable");
            return [documentRow(root)];
        });
        await handler.runSingleTransfer(true);
        expectCancelled();
    });

    it.each([
        ["a root missing from the index", [tree[1]], 1],
        ["a malformed document path", [tree[0], { ...tree[1], path: "" }], 2],
        ["an incomplete page set", [tree[0]], 2],
    ])("cancels instead of falling back to the current note for %s", async (_label, rows, count) => {
        mockRows(rows, count);
        await handler.runSingleTransfer(true);
        expectCancelled();
    });

    it("rejects an unsafe notebook ID before SQL or document writes", async () => {
        api.getDocumentLocation.mockResolvedValueOnce({ notebookId: "invalid'notebook", path: `data/nb-1/${root}.sy` });
        await handler.runSingleTransfer(true);
        expect(api.readonlySql).not.toHaveBeenCalled();
        expectCancelled();
    });

    it("does not enumerate or write when scope confirmation is cancelled", async () => {
        vi.mocked(handler.confirmSelectiveTransferScope).mockResolvedValue(false);
        await handler.runSingleTransfer(true);
        expect(api.getDocumentLocation).not.toHaveBeenCalled();
        expect(api.readonlySql).not.toHaveBeenCalled();
        expect(api.transferDocuments).not.toHaveBeenCalled();
    });
});
