/**
 * What still lifts a dimmed card or group, as `data-fade` for the styles of what is inside it:
 * `full` when nothing does, and no value at all when it is not dimmed.
 */
export function fadeOf(data: { dim: boolean; connected: boolean; preview: boolean }) {
  if (!data.dim) return undefined;
  if (data.connected) return data.preview ? "linked preview" : "linked";
  return data.preview ? "preview" : "full";
}
