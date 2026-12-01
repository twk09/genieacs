// MAC address of the WAN interface: follows LowerLayers down from the WAN IP
// interface (IP.Interface -> PPP/Ethernet.Link -> ...) to the first object
// with a MACAddress. Falls back to the RDK vendor parameter.
const wan = vpWan();
let mac = "";
let obj = wan ? wan.iface : "";
for (let hop = 0; obj && hop < 5; hop++) {
  mac = vpStr(declare(`${obj}.MACAddress`, { value: vpDaily }));
  if (mac) break;
  obj = vpObject(vpStr(declare(`${obj}.LowerLayers`, { value: vpDaily })));
}
if (!mac)
  mac = vpStr(
    declare("Device.DeviceInfo.X_COMCAST-COM_WAN_MAC", { value: vpDaily }),
  );
return { writable: false, value: [mac, "xsd:string"] };
