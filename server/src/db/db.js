const mongoose = require('mongoose');
const dns = require('dns');
const https = require('https');

// Force IPv4 first to avoid Windows IPv6 NAT64 (64:ff9b::) EACCES socket connection drops
try {
    dns.setDefaultResultOrder('ipv4first');
} catch (e) {}

const PUBLIC_IPV4_DNS = ['8.8.8.8', '1.1.1.1', '8.8.4.4', '1.0.0.1'];
const dohAgent = new https.Agent({ family: 4, keepAlive: false });
let resolvedMongoUri = null;
let reconnectTimer = null;
let listenersAttached = false;

function fetchDnsJsonOverHttps(url) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            headers: { Accept: 'application/dns-json' },
            agent: dohAgent,
            timeout: 8000,
        }, (res) => {
            let raw = '';
            res.on('data', (chunk) => { raw += chunk; });
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    return reject(new Error(`DoH HTTP ${res.statusCode}`));
                }
                try {
                    resolve(JSON.parse(raw));
                } catch (parseErr) {
                    reject(parseErr);
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error('DoH request timed out')));
        req.on('error', reject);
    });
}

async function resolveDoH(name, type) {
    const endpoints = [
        `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`,
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`,
    ];
    let lastErr = null;
    for (const url of endpoints) {
        try {
            const json = await fetchDnsJsonOverHttps(url);
            if (json && json.Status === 0 && Array.isArray(json.Answer) && json.Answer.length > 0) {
                return json.Answer;
            }
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error(`DoH returned no ${type} records for ${name}`);
}

async function expandSrvUriViaDoH(rawUri) {
    const match = String(rawUri).match(/^mongodb\+srv:\/\/(?:([^@/]+)@)?([^/?]+)(\/[^?]*)?(?:\?(.*))?$/i);
    if (!match) return rawUri;
    const [, authPart, srvHost, pathPart = '/', origQuery = ''] = match;

    const srvAnswers = await resolveDoH(`_mongodb._tcp.${srvHost}`, 'SRV');
    const hosts = srvAnswers
        .filter((a) => a.type === 33 && typeof a.data === 'string')
        .map((a) => {
            const parts = a.data.trim().split(/\s+/);
            const port = parts[2] || '27017';
            const target = (parts[3] || '').replace(/\.$/, '');
            return target ? `${target}:${port}` : null;
        })
        .filter(Boolean);

    if (hosts.length === 0) {
        throw new Error(`No SRV targets resolved via DoH for ${srvHost}`);
    }

    const mergedParams = new URLSearchParams();
    try {
        const txtAnswers = await resolveDoH(srvHost, 'TXT');
        for (const t of txtAnswers) {
            if (t.type === 16 && typeof t.data === 'string') {
                const cleaned = t.data.replace(/^"+|"+$/g, '').replace(/"\s*"/g, '');
                const txtParams = new URLSearchParams(cleaned);
                for (const [k, v] of txtParams.entries()) {
                    mergedParams.set(k, v);
                }
            }
        }
    } catch (_) {
        // Optional TXT record may not exist on all clusters
    }

    if (!mergedParams.has('tls') && !mergedParams.has('ssl')) {
        mergedParams.set('tls', 'true');
    }
    if (!mergedParams.has('authSource')) {
        mergedParams.set('authSource', 'admin');
    }

    const userParams = new URLSearchParams(origQuery);
    for (const [k, v] of userParams.entries()) {
        mergedParams.set(k, v);
    }

    const qs = mergedParams.toString();
    return `mongodb://${authPart ? `${authPart}@` : ''}${hosts.join(',')}${pathPart}${qs ? `?${qs}` : ''}`;
}

/**
 * Ensures mongodb+srv:// URIs resolve reliably on Windows / restricted ISP networks where
 * local stub DNS (::1 / fec0:: / router) refuses Node c-ares UDP SRV queries (querySrv ECONNREFUSED).
 */
async function resolveMongoConnectionUri(rawUri) {
    if (!rawUri || !String(rawUri).toLowerCase().startsWith('mongodb+srv://')) {
        return rawUri;
    }
    if (resolvedMongoUri) {
        return resolvedMongoUri;
    }

    const hostMatch = String(rawUri).match(/^mongodb\+srv:\/\/(?:[^@/]+@)?([^/?]+)/i);
    const srvHost = hostMatch && hostMatch[1];
    if (!srvHost) return rawUri;

    // Tier 1: Try current system DNS servers first
    try {
        await dns.promises.resolveSrv(`_mongodb._tcp.${srvHost}`);
        resolvedMongoUri = rawUri;
        return resolvedMongoUri;
    } catch (sysDnsErr) {
        console.warn(`⚠️ [MongoDB DNS] System DNS SRV lookup failed (${sysDnsErr.code || sysDnsErr.message}). Applying fallback DNS...`);
    }

    // Tier 2: Switch Node c-ares resolver to public IPv4 DNS (fixes Windows ::1 / fec0:: / router SRV refusal)
    try {
        const existingIpv4 = dns.getServers().filter((s) =>
            !s.includes(':') && !s.startsWith('127.') && !PUBLIC_IPV4_DNS.includes(s)
        );
        dns.setServers([...PUBLIC_IPV4_DNS, ...existingIpv4]);
        await dns.promises.resolveSrv(`_mongodb._tcp.${srvHost}`);
        console.log('✅ [MongoDB DNS] Public IPv4 DNS resolvers (8.8.8.8, 1.1.1.1) resolved SRV records successfully.');
        resolvedMongoUri = rawUri;
        return resolvedMongoUri;
    } catch (pubDnsErr) {
        console.warn(`⚠️ [MongoDB DNS] Direct UDP DNS fallback failed (${pubDnsErr.code || pubDnsErr.message}). Resolving SRV via DNS-over-HTTPS...`);
    }

    // Tier 3: Expand mongodb+srv:// into standard mongodb:// shard list over HTTPS (port 443)
    const expandedUri = await expandSrvUriViaDoH(rawUri);
    console.log('✅ [MongoDB DNS] Resolved MongoDB SRV/TXT records via DNS-over-HTTPS.');
    resolvedMongoUri = expandedUri;
    return resolvedMongoUri;
}

function scheduleReconnect() {
    if (reconnectTimer || mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) {
        return;
    }
    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (mongoose.connection.readyState !== 1) {
            resolvedMongoUri = null;
            await connectDB();
        }
    }, 10000);
    if (reconnectTimer.unref) reconnectTimer.unref();
}

async function connectDB() {
    try {
        const rawMongoUrl = process.env.MONGODB_URL || 'mongodb://127.0.0.1:27017/hms';
        
        if (!process.env.MONGODB_URL) {
            console.warn('⚠️ MONGODB_URL is not defined in environment variables. Falling back to local database: mongodb://127.0.0.1:27017/hms');
        }

        // Validate connection string format
        if (rawMongoUrl.includes('mongodb+srv://') || rawMongoUrl.includes('mongodb://')) {
            console.log('🔗 Attempting to connect to MongoDB...');
        } else {
            console.error('❌ Invalid MongoDB connection string format');
            console.error('   Expected format: mongodb+srv://username:password@cluster.mongodb.net/databaseName');
            process.exit(1);
        }

        const mongoUrl = await resolveMongoConnectionUri(rawMongoUrl);

        // MongoDB connection options optimized for high-concurrency HMS workloads
        const options = {
            family: 4,
            serverSelectionTimeoutMS: 15000,
            socketTimeoutMS: 45000,
            connectTimeoutMS: 15000,
            retryWrites: true,
            w: 'majority',
            maxPoolSize: 50, // Maintain up to 50 concurrent socket connections
            minPoolSize: 5,  // Maintain at least 5 warm socket connections
            maxIdleTimeMS: 30000,
        };

        await mongoose.connect(mongoUrl, options);
        console.log('✅ Connected to MongoDB successfully');

        // Handle connection events (register once)
        if (!listenersAttached) {
            listenersAttached = true;
            mongoose.connection.on('error', (err) => {
                console.error('❌ MongoDB connection error:', err.message);
            });

            mongoose.connection.on('disconnected', () => {
                console.warn('⚠️  MongoDB disconnected');
            });
        }

        // Drop old username index if it exists (migration fix)
        // This fixes the E11000 duplicate key error for username field
        try {
            const User = mongoose.connection.collection('users');
            const indexes = await User.indexes();
            const usernameIndex = indexes.find(idx => idx.name === 'username_1');

            if (usernameIndex) {
                await User.dropIndex('username_1');
                console.log('✓ Dropped old username_1 index (migration fix)');
            }
        } catch (indexError) {
            // Index might not exist or collection might not exist, ignore error
            // Code 26 is "NamespaceNotFound", Code 27 is "IndexNotFound"
            if (indexError.code !== 27 && indexError.code !== 26 && indexError.codeName !== 'IndexNotFound' && indexError.codeName !== 'NamespaceNotFound') {
                console.log('Note: Could not check/drop username index:', indexError.message);
            }
        }
    } catch (err) {
        console.error('❌ Database connection error:', err.message);
        
        // Provide helpful error messages
        if (err.message.includes('IP') || err.message.includes('whitelist') || err.message.includes('ReplicaSetNoPrimary')) {
            console.error('\n💡 IP Whitelist / Network Access Issue:');
            console.error('   1. Go to MongoDB Atlas → Network Access (or Security → Network Access)');
            console.error('   2. Click "Add IP Address"');
            console.error('   3. Add 0.0.0.0/0 (allow from anywhere) OR your current IP address');
            console.error('   4. IMPORTANT: Wait 2-5 minutes for changes to propagate');
            console.error('   5. If you added 0.0.0.0/0, make sure it shows as "Active" in the list');
            console.error('   6. Try restarting your server after waiting\n');
        } else if (err.message.includes('authentication') || err.message.includes('bad auth')) {
            console.error('\n💡 Authentication Issue:');
            console.error('   1. Check your MongoDB Atlas username and password');
            console.error('   2. If your password contains special characters, URL encode them:');
            console.error('      - @ becomes %40');
            console.error('      - : becomes %3A');
            console.error('      - / becomes %2F');
            console.error('      - # becomes %23');
            console.error('      - Space becomes %20');
            console.error('   3. Ensure your database user has proper permissions');
            console.error('   4. Verify your connection string format:');
            console.error('      mongodb+srv://username:password@cluster.mongodb.net/databaseName\n');
        } else if (err.message.includes('ENOTFOUND') || err.message.includes('getaddrinfo') || err.message.includes('querySrv') || err.message.includes('ECONNREFUSED')) {
            console.error('\n💡 Network/DNS Issue:');
            console.error('   1. Check your internet connection');
            console.error('   2. Verify the MongoDB Atlas cluster is running');
            console.error('   3. Check if local firewall/ISP is blocking DNS or port 27017\n');
        }
        
        // Schedule automatic background reconnect retry without crashing the HTTP server
        scheduleReconnect();
    }
}

connectDB.resolveMongoConnectionUri = resolveMongoConnectionUri;
connectDB.expandSrvUriViaDoH = expandSrvUriViaDoH;
connectDB.getResolvedMongoUri = () => resolvedMongoUri || process.env.MONGODB_URL || 'mongodb://127.0.0.1:27017/hms';

module.exports = connectDB;