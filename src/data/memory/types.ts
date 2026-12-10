export type Statement = { id: number; repo: string; number: number | null; text: string };
export type StatementWork = Statement & { source_kind: string; source_id: string; item_title: string; embedded: boolean };
export type StatementVec = Statement & { source_kind: string; item_title: string; at: string; model: string; vec: Uint8Array };
export type StatementView = Statement & { kind: string | null; state: string | null; title: string | null };
