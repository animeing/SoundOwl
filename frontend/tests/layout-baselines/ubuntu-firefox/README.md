# Layout Baselines

These PNG files are generated in dark mode with synthetic test data only.
Source revision: `13bd41fd66fd76da72255bfc0fd7d4b65123b107`.
The update script routes API, media, and WebSocket requests to synthetic test data.
Each route stores default.png and full-layout.png so the fullscreen/full layout control is also covered.
Omitted routes: sound-sculpt-debug.

Do not capture or commit screenshots that contain real song titles, lyrics, artwork, or audio-related user data.

Refresh the baselines on a pull request by posting the exact comment `/update-layout-baselines`.
Run the committed comparison locally with `npm run test:layout:local --prefix frontend`.
