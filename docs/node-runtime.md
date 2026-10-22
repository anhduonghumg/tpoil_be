# Node.js runtime

Project runtime: **Node.js 24.22.1 LTS**, selected on 22 October 2026.
The backend `.nvmrc` records the verified version. Both backend and frontend use this runtime.

On this Windows machine, Node is managed by NVM for Windows. Switch explicitly:

```powershell
nvm install 24.22.1 64
nvm use 24.22.1
node --version
```

Node 24.22.1 includes the 21 October 2026 security fixes. The Node 24 support schedule ends on 30 April 2028.
Sources: https://nodejs.org/en/blog/release/v24.22.1/ and https://github.com/nodejs/Release/blob/main/schedule.json.

Update to subsequent security patches in the Node 24 line. Evaluate Node 26 when it enters LTS (scheduled for 28 October 2026), including NestJS/Prisma/native modules, frontend build and durable invoice worker recovery before changing the project runtime again.

Changing NVM's selected version affects new processes. Restart existing project processes to apply a runtime upgrade. Development services were deliberately left stopped after this upgrade at the user's request.
