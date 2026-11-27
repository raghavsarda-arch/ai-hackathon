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
