const express = require('express');
const Docker = require('dockerode');
const cors = require('cors');
const path = require('path');
const fs = require('fs').promises;
const os = require('os');

const app = express();
const docker = new Docker({ socketPath: '/var/run/docker.sock' });

// IP Detection
function getLocalIP() {
  if (process.env.DOMAIN && process.env.DOMAIN !== 'localhost') {
    return process.env.DOMAIN;
  }
  const interfaces = os.networkInterfaces();
  if (interfaces['eth0']) {
    for (const iface of interfaces['eth0']) {
      if (iface.family === 'IPv4') return iface.address;
    }
  }
  return 'localhost';
}

const LOCAL_IP = getLocalIP();
const PORT = process.env.PORT || 3000;
const PROFILE_DIR = process.env.PROFILE_DIR || '/data/profiles';
const VNC_PASSWORD = 'browser123';
const VNC_USER = 'kasm_user';

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ====== ALL ROUTES ======

// Health check - BASIC
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    ip: LOCAL_IP, 
    port: PORT,
    timestamp: new Date().toISOString()
  });
});

// Server info
app.get('/api/server-info', (req, res) => {
  res.json({
    status: 'ok',
    ip: LOCAL_IP,
    port: PORT,
    mainURL: `http://${LOCAL_IP}:${PORT}`,
    vncNote: 'VNC uses HTTPS with self-signed certificate'
  });
});

// List all browsers
app.get('/api/browsers', async (req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });
    const browsers = [];
    
    for (const c of containers) {
      if (c.Names && c.Names.some(n => n.startsWith('/browser-'))) {
        const info = await docker.getContainer(c.Id).inspect();
        const ports = info.NetworkSettings.Ports['6901/tcp'];
        const hostPort = ports && ports.length > 0 ? ports[0].HostPort : null;
        
        browsers.push({
          profile: c.Names[0].replace('/browser-', ''),
          state: c.State,
          port: hostPort,
          vncUrl: hostPort ? `https://${LOCAL_IP}:${hostPort}/vnc.html?autoconnect=true&password=${VNC_PASSWORD}&username=${VNC_USER}&resize=remote` : null
        });
      }
    }
    
    res.json({ success: true, browsers });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Launch browser
app.post('/api/browser/launch', async (req, res) => {
  const { profileName } = req.body;
  
  if (!profileName) {
    return res.status(400).json({ success: false, error: 'Profile name required' });
  }
  
  console.log(`\n🚀 Launch: ${profileName}`);
  
  try {
    const containerName = `browser-${profileName}`;
    const containers = await docker.listContainers({ all: true });
    const existing = containers.find(c => c.Names.includes(`/${containerName}`));
    
    let vncPort, status;
    
    if (existing) {
      console.log(`📦 Existing: ${existing.State}`);
      
      if (existing.State !== 'running') {
        await docker.getContainer(existing.Id).remove({ force: true });
        console.log('🗑️  Removed old container');
      } else {
        const info = await docker.getContainer(existing.Id).inspect();
        const ports = info.NetworkSettings.Ports['6901/tcp'];
        vncPort = ports[0].HostPort;
        status = 'running';
        
        const vncUrl = `https://${LOCAL_IP}:${vncPort}/vnc.html?autoconnect=true&password=${VNC_PASSWORD}&username=${VNC_USER}&resize=remote`;
        
        console.log(`✅ Already running: ${vncUrl}`);
        
        return res.json({
          success: true,
          status,
          profileName,
          vncPort,
          vncUrl,
          directUrl: `https://${LOCAL_IP}:${vncPort}/`,
          ip: LOCAL_IP
        });
      }
    }
    
    // Create new
    console.log('🆕 Creating container...');
    const profilePath = path.join(PROFILE_DIR, profileName);
    await fs.mkdir(profilePath, { recursive: true });
    
    const container = await docker.createContainer({
      name: containerName,
      Image: 'kasmweb/chrome:1.14.0',
      Env: [
        `VNC_PW=${VNC_PASSWORD}`,
        'RESOLUTION=1920x1080',
      ],
      HostConfig: {
        PortBindings: {
          '6901/tcp': [{ HostPort: '0' }]
        },
        Binds: [],
        Memory: 4294967296,
        MemorySwap: 6442450944,
        NanoCPUs: 2000000000,
      },
      Labels: {
        'managed-by': 'persistent-browser',
        'profile': profileName
      }
    });
    
    console.log('▶️  Starting...');
    await container.start();
    console.log('⏳ Booting (10s)...');
    await new Promise(resolve => setTimeout(resolve, 10000));
    
    const info = await container.inspect();
    const ports = info.NetworkSettings.Ports['6901/tcp'];
    vncPort = ports[0].HostPort;
    status = 'created';
    
    const vncUrl = `https://${LOCAL_IP}:${vncPort}/vnc.html?autoconnect=true&password=${VNC_PASSWORD}&username=${VNC_USER}&resize=remote`;
    
    console.log(`✅ Browser ready!`);
    console.log(`🔗 ${vncUrl}\n`);
    
    res.json({
      success: true,
      status,
      profileName,
      vncPort,
      vncUrl,
      directUrl: `https://${LOCAL_IP}:${vncPort}/`,
      ip: LOCAL_IP,
      note: 'Accept certificate warning (self-signed)'
    });
    
  } catch (err) {
    console.error('❌ Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Stop browser
app.post('/api/browser/stop', async (req, res) => {
  const { profileName } = req.body;
  try {
    const containers = await docker.listContainers({ all: true });
    const existing = containers.find(c => c.Names.includes(`/browser-${profileName}`));
    if (existing && existing.State === 'running') {
      await docker.getContainer(existing.Id).stop();
      console.log(`⏹️  Stopped: ${profileName}`);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete browser
app.delete('/api/browser/:profileName', async (req, res) => {
  const { profileName } = req.params;
  try {
    const containers = await docker.listContainers({ all: true });
    const existing = containers.find(c => c.Names.includes(`/browser-${profileName}`));
    if (existing) {
      await docker.getContainer(existing.Id).remove({ force: true });
    }
    const profilePath = path.join(PROFILE_DIR, profileName);
    await fs.rm(profilePath, { recursive: true, force: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ====== START SERVER ======
(async () => {
  await fs.mkdir(PROFILE_DIR, { recursive: true });
  
  try {
    const info = await docker.info();
    console.log(`✅ Docker v${info.ServerVersion}`);
  } catch (err) {
    console.error('❌ Docker error:', err.message);
  }
  
  app.listen(PORT, '0.0.0.0', () => {
    console.log('\n' + '='.repeat(55));
    console.log('☁️  PERSISTENT BROWSER MANAGER');
    console.log('='.repeat(55));
    console.log(`📍 IP: ${LOCAL_IP}`);
    console.log(`🌐 URL: http://${LOCAL_IP}:${PORT}`);
    console.log(`📋 Health: http://${LOCAL_IP}:${PORT}/api/health`);
    console.log('='.repeat(55) + '\n');
  });
})();


