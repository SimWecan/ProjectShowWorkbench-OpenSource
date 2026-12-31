import { createApp } from "../server/app.mjs";

// The provider is selected synchronously during construction, never by a request.
export function createSecretaryApp(options, provider) {
  const previous = process.env.PROJECTSHOW_SECRETARY_PROVIDER;
  try {
    if (provider === undefined) delete process.env.PROJECTSHOW_SECRETARY_PROVIDER;
    else process.env.PROJECTSHOW_SECRETARY_PROVIDER = provider;
    return createApp(options);
  } finally {
    if (previous === undefined) delete process.env.PROJECTSHOW_SECRETARY_PROVIDER;
    else process.env.PROJECTSHOW_SECRETARY_PROVIDER = previous;
  }
}
