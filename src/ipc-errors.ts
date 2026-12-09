/** The daemon took the request but gave no answer (timeout, or it closed first): it may still be acting on it. */
export class IpcNoResponse extends Error {}
