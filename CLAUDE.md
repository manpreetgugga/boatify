# No Paddle

## "build release" (or just "release")
When the owner says this, get the signed Google Play bundle without asking for a password. It works on any PC that is
signed in to GitHub as the owner (`gh auth login`): GitHub builds it (.github/workflows/build.yml) with the stored secrets.
1. The version in package.json must be higher than the one live on Google Play.
2. GitHub builds every push to main. For a build without a push: `gh workflow run build.yml`.
3. `gh run list -L 3` for the run's number, `gh run watch <number> --exit-status`, `gh run download <number> --dir out`.
4. Tell the owner where the .aab is. The owner uploads it to Google Play.
- Never build the Play bundle on a PC: it would carry test ads and the wrong key.
- Never print, copy or commit a key or password.
