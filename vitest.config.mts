import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Isolate deterministic automated unit tests from the developer's live local `.env`
    // so `npm test` never accidentally invokes live Gmail or Gemini APIs.
    env: {
      DRY_RUN: 'true',
      ALLOW_EXTERNAL_WRITES: 'false',
      MAILOPS_AI_PROVIDER: 'mock',
      MAILOPS_GMAIL_PROVIDER: 'mock',
      GEMINI_API_KEY: '',
    },
  },
});
