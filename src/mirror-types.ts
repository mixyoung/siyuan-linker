import type { BlockAttrs, BlockIdentityRow } from "./siyuan-api";
import type { DeletionTombstone, NotebookMapping, SyncProfile, SyncScope } from "./sync-types";

export * from "./sync-types";

export const MIRROR_SCHEMA_VERSION = 1 as const;
export const WORKSPACE_IDENTITY_PATH = "data/storage/petal/siyuan-linker/workspace-identity.json";
export const MIRROR_LINEAGES_PATH = "data/storage/petal/siyuan-linker/mirror-lineages.json";

export interface WorkspaceIdentity {
    schemaVersion: typeof MIRROR_SCHEMA_VERSION;
    workspaceId: string;
    createdAt: string;
}

export interface AssetFingerprint {
    path: string;
    sha256: string;
}

// v6 binds logical resource locations and includes PDF annotation sidecars.
// Known old baselines require verified migration, never implicit adoption.
export const BASELINE_HASH_VERSION = 6;

export interface MirrorAssetSnapshot extends AssetFingerprint {
    content: Blob;
    logicalPath?: string;
    kind?: "file" | "pdf-annotation";
}

export interface MirrorAssetReference {
    link: string;
    path: string;
    pdf: boolean;
}

export interface MirrorDocumentBaseline {
    hashVersion: number;
    documentId: string;
    notebookId: string;
    path: string;
    logicalPath?: string;
    hpath: string;
    domSha256: string;
    identityRowsSha256: string;
    attrsSha256: string;
    assetsSha256: string;
    fingerprint: string;
    blockIds: string[];
    assets: AssetFingerprint[];
}

export type MirrorConflictClassification =
    | "missing-destination"
    | "unchanged"
    | "source-changed"
    | "destination-changed"
    | "converged"
    | "conflict";

export interface PendingMirrorOperation {
    operationId: string;
    pairId: string;
    sourceWorkspaceId: string;
    destinationWorkspaceId: string;
    documentIds: string[];
    startedAt: string;
    scope?: SyncScope;
    notebookIds?: string[];
    actionsCount?: number;
}

export interface MirrorPeerRecord {
    pairId: string;
    localWorkspaceId: string;
    peerWorkspaceId: string;
    notebookIds: string[];
    createdAt: string;
    updatedAt: string;
    baselines: Record<string, MirrorDocumentBaseline>;
    pendingOperation?: PendingMirrorOperation;
    notebookMappings?: NotebookMapping[];
    tombstones?: Record<string, DeletionTombstone>;
    generation?: number;
    profiles?: SyncProfile[];
}

export interface MirrorLineageStore {
    schemaVersion: typeof MIRROR_SCHEMA_VERSION;
    workspaceId: string;
    peers: Record<string, MirrorPeerRecord>;
}

export type MirrorPairStatusState = "loading" | "ready" | "unknown";

export interface MirrorPairStatus {
    state: MirrorPairStatusState;
    valid: boolean;
    reasons: string[];
    sourceIdentity: WorkspaceIdentity | null;
    destinationIdentity: WorkspaceIdentity | null;
    sourceRecord: MirrorPeerRecord | null;
    destinationRecord: MirrorPeerRecord | null;
    allowedNotebookIds: string[];
    /** Destination IDs corresponding to the currently usable mappings. */
    allowedDestinationNotebookIds?: string[];
    missingNotebooks?: { side: "source" | "destination"; id: string }[];
    pending: boolean;
}

export interface MirrorPairingResult {
    sourceIdentity: WorkspaceIdentity;
    destinationIdentity: WorkspaceIdentity;
    pairId: string;
    allowedNotebookIds: string[];
    destinationIdentityRotated: boolean;
}

export interface MirrorDocumentSnapshot {
    documentId: string;
    notebookId: string;
    path: string;
    hpath: string;
    dom: string;
    attrs: BlockAttrs;
    managedAttrs: BlockAttrs;
    identityRows: BlockIdentityRow[];
    blockIds: string[];
    assets: MirrorAssetSnapshot[];
    assetReferences?: MirrorAssetReference[];
    /** Runtime-only v5 projection, available only when the old inputs are provable. */
    legacyBaseline?: MirrorDocumentBaseline;
    baseline: MirrorDocumentBaseline;
}

export type MirrorFailureState = "before-write" | "rolled-back" | "partial" | "metadata-commit";

export interface MirrorErrorDetails {
    state: MirrorFailureState;
    operationId?: string;
    cause: string;
    rollbackErrors?: string[];
    residualAssetPaths?: string[];
    /** Document IDs whose no-baseline (first-sync) content conflicts blocked the batch. */
    firstSyncConflicts?: string[];
}

export class MirrorOperationError extends Error {
    readonly details: MirrorErrorDetails;

    constructor(message: string, details: MirrorErrorDetails) {
        super(message);
        this.name = "MirrorOperationError";
        this.details = details;
    }
}
