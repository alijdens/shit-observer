// A pending pairing request, as the row above the prompt shows it.
export type PairingRow = {
  id: string
  code: string
  description: string
  address: string
  // While Approve or Deny runs, and once it succeeded, the buttons give way to `note`.
  isBusy?: boolean
  isDone?: boolean
  // The request ended while the row still had something to show.
  isEnded?: boolean
  // What the last Approve or Deny said, or that it is running.
  note?: string
}

declare module 'claude-code' {
  interface PluginState {
    // shit setup names the plugin after its marketplace, here too.
    'shit': { pairingRequests: PairingRow[] }
  }
}
