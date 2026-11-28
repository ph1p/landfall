// No node: imports: the web UI's Edge card says it the same way as lf edge.

/** How the edge checks the servers of its group, as lf edge and the Edge card say it. */
export const edgeHealthText = (h: { path: string; interval: string } | null) => (h ? `checking ${h.path} every ${h.interval}` : "without a health check");
