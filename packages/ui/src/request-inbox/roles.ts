export const roles = {
  guest: 'ui.requests.roles.guest', viewer: 'ui.requests.roles.viewer',
  editor: 'ui.requests.roles.editor', admin: 'ui.requests.roles.admin',
}

export interface CurrentMembership {
  workspaceId: string
  name: string
  role: keyof typeof roles
}
