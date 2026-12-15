// Client disconnects are distinct from a runtime outage. Do not cache the
// abandoned response or turn an interrupted shared probe into a 500.
export async function serveRuntimeRequest(
  request: Request,
  run: () => Promise<Response>
): Promise<Response> {
  const closed = () =>
    new Response(null, { status: 499, headers: { 'cache-control': 'no-store' } });
  if (request.signal.aborted) return closed();
  try {
    const response = await run();
    return request.signal.aborted ? closed() : response;
  } catch (error) {
    if (request.signal.aborted) return closed();
    throw error;
  }
}
