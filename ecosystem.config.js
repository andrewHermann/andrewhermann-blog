module.exports = {
  apps: [
    {
      name: 'frontend',
      script: 'npm',
      args: 'run serve',
      cwd: '/path/to/your/project',
      env: {
        NODE_ENV: 'production',
        PORT: 5000
      }
    },
    {
      name: 'backend-api',
      script: 'server.js',
      cwd: '/path/to/your/project/backend',
      env: {
        NODE_ENV: 'production',
        PORT: 5001
      }
    }
  ]
};
