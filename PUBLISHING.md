# Publishing Branch Radar

## 1. Git + GitHub (one time)
    cd branch-radar
    git init -b main
    git add . && git commit -m "Branch Radar 1.0.0"
    # create an EMPTY repo on github.com first, then:
    git remote add origin https://github.com/YOUR_USER/branch-radar.git
    git push -u origin main
    git tag v1.0.0 && git push --tags

## 2. Replace placeholders
Search for `YOUR_` in the project: package.json (publisher, repository), LICENSE (name),
README.md and extension.js (Buy-me-a-coffee link; Fileveda link).

## 3. VS Code Marketplace
1. Create a publisher: https://marketplace.visualstudio.com/manage (sign in with a Microsoft account).
2. Create a Personal Access Token at https://dev.azure.com -> User settings -> Personal access tokens
   (Organization: All accessible organizations, Scope: Marketplace > Manage).
3. `npx @vscode/vsce login your-publisher-id` (paste the token), then `npm run publish`.

## 4. Open VSX (VSCodium, Cursor, Gitpod, ...)
1. Sign in at https://open-vsx.org with GitHub, accept the Publisher Agreement, create an access token.
2. `npx ovsx create-namespace your-publisher-id -p <token>` (one time; use the same id as `publisher`)
3. `npx ovsx publish branch-radar-1.0.0.vsix -p <token>`

## 5. Next releases
Edit code -> bump `version` in package.json -> update CHANGELOG.md -> commit -> `git tag vX.Y.Z` ->
`npm run publish` (Marketplace) + `npx ovsx publish <file>.vsix -p <token>` (Open VSX).
