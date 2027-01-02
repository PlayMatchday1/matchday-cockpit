/* A COUNT THAT REFRESHES ON A TIMER ASKS ONLY WHILE SOMEBODY CAN SEE IT (Ryan, 2027-01-02). Every open tab used to ask all
 * day, looked at or not. Each hook still asks the moment its tab is looked at again. `hiddenMs`: for a count that shows
 * outside the page (the dot on the tab's icon), how often to ask while hidden; left out, it does not. */
export function pollWhileVisible(run: () => void, everyMs: number, hiddenMs?: number): () => void {
  let last = Date.now();
  const timer = setInterval(() => {
    if (document.visibilityState !== "visible" && (hiddenMs == null || Date.now() - last < hiddenMs)) return;
    last = Date.now();
    run();
  }, everyMs);
  return () => clearInterval(timer);
}
