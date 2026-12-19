export async function onRequest(context) {
  const url = new URL(context.request.url);

  if (url.pathname === "/ws") {
    return context.env.GAME_SERVER.fetch(context.request);
  }

  return context.next();
}
