// IPv4 address of the WAN interface, whatever its instance number on this
// model. Falls back to the RDK vendor parameter when no interface qualifies.
const wan = vpWan();
let ip = wan ? wan.ip : "";
if (!ip)
  ip = vpStr(
    declare("Device.DeviceInfo.X_COMCAST-COM_WAN_IP", { value: vpNow }),
  );
return { writable: false, value: [ip, "xsd:string"] };
