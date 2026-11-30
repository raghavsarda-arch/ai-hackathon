# Go Easy

Real-time ride-hailing demo: passenger app, driver app, live tracking, fare engine and dispatch.

## Run locally
    npm install
    npm start        # http://localhost:3000/demo.html  (passenger + driver profiles side by side)

## Deploy (Render, free tier)
1. Push this folder to a GitHub repo.
2. On render.com: New > Blueprint (or Web Service) > pick the repo. `render.yaml` sets everything up.
3. Open `https://<your-service>.onrender.com/demo.html`.

Notes: the app needs a long-running Node server (socket.io), so it does not run on Vercel's serverless functions.
Data is stored in `data.json` on the server disk, which resets on redeploy; demo drivers and passengers are re-created at startup.
Set `FLEET=off` to disable the simulated driver fleet.

## AI features
- **AI ride assistant** (`/api/ai/assist`): book by typing or speaking in English, Hindi or Kannada. Uses Claude when `ANTHROPIC_API_KEY` is set (optional `AI_MODEL`, default `claude-haiku-5-5`); otherwise a built-in rule parser is used.
- **Explainable driver matching**: each candidate driver gets a transparent 0-100 score (closeness, rating, reliability, experience, vehicle fit) shown to the passenger as "Why this driver?".
- **Safety Guardian**: monitors live trips for route deviation and long stops, asks the passenger "Are you okay?", and alerts the trusted contact with a live tracking link (`/track.html`) if there is no response or SOS is pressed. SMS delivery is simulated (logged on the server).
- **Smart pickup spot**: suggests a nearby main-road meeting point using OpenStreetMap data.
- **Ride pooling**: route-overlap matching with a demo co-rider and a pooled fare discount.
- Demo day: on `/demo.html` use the "Simulate route deviation" button during an autopilot trip.