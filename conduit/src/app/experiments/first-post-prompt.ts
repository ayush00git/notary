// Flagsmith experiment: does a "write your first article" card on the home
// page make new users publish?
//
//   control       no card (the flag's own value, "none")
//   write_prompt  the card below, shown to users who have not published yet
//
// The flag is read with getExperimentFlag, which records the $flag_exposure
// for enrolled identities itself. The conversion is "article_published".
//
// Settings (all optional; without them the experiment is off and everyone is
// served control with nothing recorded):
//   FLAGSMITH_ENVIRONMENT_KEY  server-side or client-side environment key
//   FLAGSMITH_API_URL          e.g. http://localhost:8000 (self-hosted)
//   FIRST_POST_FLAG            name of the multivariate flag

import { Flagsmith } from '@flagsmith/nodejs';

export const ARTICLE_PUBLISHED_EVENT = 'article_published';

export interface FirstPostPrompt {
  headline: string;
  body: string;
  cta: { label: string; href: string };
}

const WRITE_PROMPT: FirstPostPrompt = {
  headline: 'Share your first article',
  body: 'Tell the community what you are working on. It takes five minutes.',
  cta: { label: 'Start writing', href: '/editor' },
};

const flagName = process.env.FIRST_POST_FLAG;
const environmentKey = process.env.FLAGSMITH_ENVIRONMENT_KEY;
const apiUrl = (process.env.FLAGSMITH_API_URL ?? 'https://edge.api.flagsmith.com').replace(/\/+$/, '');

const client =
  flagName && environmentKey
    ? new Flagsmith({
        environmentKey,
        apiUrl: `${apiUrl}/api/v1/`,
        enableEvents: true,
        eventProcessorConfig: { eventsApiUrl: `${apiUrl}/api/` },
      })
    : null;

/** The identity Flagsmith buckets on: the user's public, stable username. */
export const identityFor = (username: string): string => username;

/**
 * The card to render on the home page for this user, or null for none.
 * Reading the flag this way records the exposure for enrolled users.
 */
export async function firstPostPromptFor(username: string): Promise<FirstPostPrompt | null> {
  if (!client || !flagName) return null;
  const flag = await client.getExperimentFlag(flagName, identityFor(username));
  return flag.enabled && flag.value === 'write_prompt' ? WRITE_PROMPT : null;
}

/** The conversion: the user published an article. */
export function recordArticlePublished(username: string): void {
  if (!client) return;
  client.trackEvent(ARTICLE_PUBLISHED_EVENT, { identifier: identityFor(username) });
}

/** Sends buffered events; called on shutdown. */
export async function closeExperiments(): Promise<void> {
  if (!client) return;
  await client.flushEvents();
  await client.close();
}
