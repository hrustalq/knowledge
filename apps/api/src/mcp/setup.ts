// Moved to @knowledge/setup (#1780) so the CLI, the web fallback and the API
// installers share one setup script renderer; kept as the API's import point.
export { renderSetupInstaller, type SetupInput } from '@knowledge/setup/setup';
