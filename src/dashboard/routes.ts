/**
 * Path patterns of the dashboard server. A tunnel may mount the dashboard under a prefix (`/board/…`); every API route
 * matches with or without one. The JSON API index is `/` or a one-segment prefix only, and never `/api/` or `/healthz/`:
 * any other path ending in `/` is a 404.
 */
export const PAGE = /^\/(?:(?!(?:api|healthz)\/)[^/]+\/)?$/;
export const SNAPSHOT = /^\/(?:.*\/)?api\/snapshot$/;
export const HEALTH = /^\/(?:.*\/)?healthz$/;
/** Tern relay page: `/tern/omp` with zero or one prefix segment (a deeper path is a 404). */
export const TERN_OPEN = /^\/(?:[^/]+\/)?tern\/omp$/;
export const JOB_TRACE = /^\/(?:.*\/)?api\/job\/trace$/;
export const TRACE = /^\/(?:.*\/)?api\/turn\/(\d{1,15})\/trace$/;
export const THREAD_CONVERSATION = /^\/(?:.*\/)?api\/thread\/conversation$/;
export const MONITOR_DETAIL = /^\/(?:.*\/)?api\/monitor\/detail$/;
export const DIFF = /^\/(?:.*\/)?api\/diff$/;
export const THREAD_LIVE = /^\/(?:.*\/)?api\/thread\/live$/;
export const THREAD_LIVE_EVENTS = /^\/(?:.*\/)?api\/thread\/live\/events$/;
