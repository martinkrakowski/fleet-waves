// @generated outbound contract scaffold — refined for FC3L.
/**
 * AdmissionGateReaderPort is the outbound contract for reading the current
 * admission gate record that the FC3K outside-tenant decision decides on.
 * `read()` is called exactly once per non-default `createOrganization` call
 * and is never cached: a later call must see a freshly read gate. Returning
 * `null` or `undefined`, throwing synchronously or rejecting is treated by
 * the caller as `gate-unreadable`. The returned gate is raw data decided on
 * by `decideOutsideTenantAdmission`'s own bounded snapshot; the reader
 * neither validates nor copies it.
 */

/** Read the current admission gate record; unknown is a named caller refusal. */
export interface AdmissionGateReaderPort {
  read(): Promise<unknown>;
}
