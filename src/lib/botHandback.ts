// WHERE A HAND-BACK TO THE BOT IS RECORDED (Ryan, 2026-12-10): a change_log row at this endpoint. Written by
// POST /api/crm/threads/[id]/bot-handback, read by the auto-send tick (aiDraftAutoRun.threadMarks).
export const botHandbackPath = (threadId: string) => `/crm/threads/${threadId}/bot-handback`;
