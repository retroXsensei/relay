/** Calls the bus of the local Relay daemon. `id` is a session id, or a channel id together with `as`. */
export function busClient({ url, id, as }) {
  return async (op, args = {}) => {
    let response;
    try {
      response = await fetch(`${url}/api/channels/${encodeURIComponent(id)}/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...args, as }) });
    } catch {
      throw new Error(`Relay is not answering at ${url}`);
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message ?? `Relay answered ${response.status}`);
    return data;
  };
}

export const defaultUrl = () => process.env.RELAY_URL || `http://127.0.0.1:${process.env.RELAY_PORT || 4321}`;
