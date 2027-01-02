/** Purpose: replace interaction continuation messages while retaining IDs whose retirement failed. */
export async function replaceInteractionContinuationMessages<TPage>(input: {
  previousIds: readonly string[];
  pages: readonly TPage[];
  send: (page: TPage) => Promise<{ id: string }>;
  retire: (messageId: string) => Promise<void>;
  onMessageSent?: (messageId: string) => void;
}): Promise<string[]> {
  const currentIds: string[] = [];
  for (const page of input.pages) {
    const message = await input.send(page);
    currentIds.push(String(message.id));
    input.onMessageSent?.(String(message.id));
  }
  const remainingOldIds: string[] = [];
  for (const messageId of input.previousIds) {
    try {
      await input.retire(messageId);
    } catch {
      remainingOldIds.push(messageId);
    }
  }
  return [...currentIds, ...remainingOldIds];
}
