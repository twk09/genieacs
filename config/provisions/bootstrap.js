const now = Date.now();

// Clear cached data model to force a refresh
clear("Device", now);
clear("InternetGatewayDevice", now);

// Same walk the built-in "refresh" provision does, one wildcard level at a time
// up to MAX_DEPTH, for both roots. TR-181 devices use "Device", TR-098 "InternetGatewayDevice".
// The CPE rejects the root it does not have once (fault 9005), which GenieACS
// handles without recording a fault.
for (const root of ["Device", "InternetGatewayDevice"]) {
  let path = root;
  for (let i = 0; i < 16; i++) {
    declare(path, { path: now, object: 1, writable: 1, value: now });
    path += ".*";
  }
}
