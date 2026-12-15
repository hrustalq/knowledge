export const CONNECTOR_QUEUE = 'connector';

/**
 * The reconcile queue (#1663, session 2.2). A queue of its own, not a second job
 * name on `connector`: BullMQ workers on one queue compete for every job, so a
 * second `@Processor(CONNECTOR_QUEUE)` would consume `sync` jobs too.
 */
export const CONNECTOR_SCOPE_QUEUE = 'connector-scope';
