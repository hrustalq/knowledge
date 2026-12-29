// The public site's Ask loads the citation renderer only once an answer arrives.
export const loadCitations = () => import('./citations')

// Importing the entity barrel dynamically groups the entire chat UI with
// the tool labels and icons the app shell and public site already use.
export const loadAssistantStore = () => import('./assistant.store')
