const cfg = require('./config');

// 22:00-07:00 in Toronto: only emergencies may interrupt Julio.
function quietHours(now = new Date()) {
  const h = Number(now.toLocaleString('en-US', { timeZone: cfg.tz, hour: '2-digit', hourCycle: 'h23' }));
  return h < 7 || h >= 22;
}

module.exports = { quietHours };
