/** Requests to GitHub. Any failure is null: the caller cannot tell more either. */

export async function githubJson(url, init) {
  try {
    const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(8000) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

export const githubHeaders = (authorization) => ({
  accept: "application/vnd.github+json",
  authorization,
  "user-agent": "zpkg-accounts",
});

/** Asks as our OAuth app, which shows only public data and has its own quota. */
export const asOurApp = ({ GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret }) =>
  githubHeaders(`Basic ${btoa(`${id}:${secret}`)}`);

export const isAccount = (value) => Number.isSafeInteger(value?.id) && typeof value.login === "string";

/** The person who has this GitHub name now, or null. An organization cannot sign in, so it is not a person. */
export async function githubPerson(env, login) {
  if (!/^[a-zA-Z0-9][\w-]{0,38}$/.test(login)) return null;
  const found = await githubJson(`https://api.github.com/users/${login}`, { headers: asOurApp(env) });
  return isAccount(found) && found.type === "User" ? found : null;
}
