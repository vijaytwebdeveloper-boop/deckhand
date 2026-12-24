// Container names resolve to the loopback address of their process, like on a Docker network.
import dns from "node:dns";
const real = dns.lookup;
dns.lookup = (host, options, cb) => {
  const n = /^dh-.*-(\d+)$/.exec(host)?.[1];
  if (!n) return real(host, options, cb);
  const address = `127.0.0.${Number(n) + 10}`;
  if (options.all) cb(null, [{ address, family: 4 }]); else cb(null, address, 4);
};
