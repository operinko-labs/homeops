export interface Site { repo: string; namespace: string; deployment: string }

export const OWNER = 'operinko-labs'
export const SITES: Site[] = [
  { repo: 'kyronautopalvelu', namespace: 'kyronautopalvelu', deployment: 'kyronautopalvelu' },
  { repo: 'medikabalans', namespace: 'medikabalans', deployment: 'medikabalans-admin' },
  { repo: 'ruoka-admin', namespace: 'ruoka', deployment: 'ruoka-admin' },
  { repo: 'leo_cal', namespace: 'leo-cal', deployment: 'leo-cal' },
  { repo: 'ruskonkesateatteri', namespace: 'ruskonkesateatteri', deployment: 'ruskonkesateatteri' },
]
export const REQUIRED_CHECK = 'Build & Push / Build & Push (pull_request)'
export const BOT = 'security-bot', AGY = 'agy-reviewer', OLLI = 'ollie-admin'
