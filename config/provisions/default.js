const now = Date.now();

// Refresh the whole data model daily
const daily = Date.now(86400000);

// Flag the data model: TR-181 devices use the "Device" root, TR-098 devices
// "InternetGatewayDevice". SoftwareVersion is part of every Inform, so this
// costs no extra RPC once the device has been seen.
const tr181 =
  declare("Device.DeviceInfo.SoftwareVersion", { value: 1 }).size > 0;
const tr098 =
  declare("InternetGatewayDevice.DeviceInfo.SoftwareVersion", { value: 1 })
    .size > 0;
declare("Tags.TR181", null, { value: tr181 });
declare("Tags.TR098", null, { value: tr098 });

// Discover the rows of a table ("A.B.*") and every object above it, one
// GetParameterNames per level. Without this, rows added on the CPE never
// appear and removed rows keep failing with fault 9005.
function discover(table, every) {
  const segs = table.split(".");
  for (let i = 1; i < segs.length; i++)
    declare(segs.slice(0, i).join(".") + ".*", { path: every });
}

if (tr181) {
  const hourly = Date.now(3600000);

  declare("Device.*", { value: daily });

  // Table rows: rarely changing tables daily, client lists on every inform
  discover("Device.WiFi.SSID.*", daily);
  discover("Device.WiFi.Radio.*", daily);
  discover("Device.WiFi.AccessPoint.*", daily);
  discover("Device.IP.Interface.*.IPv4Address.*", daily);
  discover("Device.DHCPv4.Server.Pool.*", daily);
  discover("Device.Services.VoiceService.*.SIP.Network.*", daily);
  discover("Device.Services.VoiceService.*.SIP.Client.*", daily);
  discover("Device.Services.VoiceService.*.CallControl.Line.*", daily);
  discover("Device.DeviceInfo.TemperatureStatus.TemperatureSensor.*", daily);
  discover("Device.Hosts.Host.*", now);
  discover("Device.WiFi.AccessPoint.*.AssociatedDevice.*", now);
  discover("Device.DHCPv4.Server.Pool.*.Client.*.IPv4Address.*", now);

  // Wi-Fi
  declare("Device.WiFi.SSID.*.SSID", { value: now });
  declare("Device.WiFi.SSID.*.BSSID", { value: now });
  declare("Device.WiFi.Radio.*.Alias", { value: now });
  declare("Device.WiFi.Radio.*.Status", { value: now });
  declare("Device.WiFi.Radio.*.Channel", { value: now });
  declare("Device.WiFi.Radio.*.CurrentOperatingChannelBandwidth", {
    value: now,
  });
  declare("Device.WiFi.Radio.*.OperatingFrequencyBand", { value: now });
  declare("Device.WiFi.Radio.*.TransmitPower", { value: now });
  declare("Device.WiFi.Radio.*.RegulatoryRegionSubRegion", { value: hourly });
  declare("Device.WiFi.AccessPoint.*.AssociatedDeviceNumberOfEntries", {
    value: now,
  });
  declare("Device.WiFi.AccessPoint.*.Security.KeyPassphrase", {
    value: hourly,
  });
  declare("Device.WiFi.AccessPoint.*.AssociatedDevice.*.*", { value: now });

  // Network and LAN hosts
  declare("Device.IP.Interface.*.IPv4Address.*.IPAddress", { value: now });
  declare("Device.IP.Interface.*.Stats.BytesSent", { value: now });
  declare("Device.IP.Interface.*.Stats.BytesReceived", { value: now });
  declare("Device.Hosts.Host.*.HostName", { value: now });
  declare("Device.Hosts.Host.*.IPAddress", { value: now });
  declare("Device.Hosts.Host.*.PhysAddress", { value: now });
  declare("Device.DHCPv4.Server.Pool.*.ClientNumberOfEntries", { value: now });
  declare("Device.DHCPv4.Server.Pool.*.Client.*.Chaddr", { value: now });
  declare("Device.DHCPv4.Server.Pool.*.Client.*.Alias", { value: now });
  declare("Device.DHCPv4.Server.Pool.*.Client.*.IPv4Address.*.IPAddress", {
    value: now,
  });
  declare(
    "Device.DHCPv4.Server.Pool.*.Client.*.IPv4Address.*.LeaseTimeRemaining",
    { value: now },
  );

  // Device status
  declare("Device.DeviceInfo.*", { value: now });
  declare("Device.DeviceInfo.MemoryStatus.*", { value: now });
  declare("Device.DeviceInfo.ProcessStatus.*", { value: now });
  declare("Device.DeviceInfo.TemperatureStatus.TemperatureSensor.*.*", {
    value: now,
  });

  // Voice: "X.*.*" reads the parameters of every row of table X
  declare("Device.Services.VoiceService.*.*", { value: hourly });
  declare("Device.Services.VoiceService.*.SIP.*", { value: now });
  declare("Device.Services.VoiceService.*.SIP.Network.*.*", { value: now });
  declare("Device.Services.VoiceService.*.SIP.Client.*.*", { value: now });
  declare("Device.Services.VoiceService.*.CallControl.*", { value: now });
  declare("Device.Services.VoiceService.*.CallControl.Line.*.*", {
    value: now,
  });

  // Model-independent values (config/virtual-parameters), recomputed on
  // every inform from the values fetched above
  declare("VirtualParameters.WAN_IP", { value: now });
  declare("VirtualParameters.WAN_MAC", { value: now });
  declare("VirtualParameters.SSID_2G", { value: now });
  declare("VirtualParameters.SSID_5G", { value: now });

  // Vendor extensions (ignored on models without them)
  declare("Device.Services.X_Dzsi.*", { value: now });
  declare("Device.Services.X_Dzsi.CloudCheck.*", { value: now });
}

if (tr098) {
  declare("InternetGatewayDevice.*", { value: daily });
  declare("InternetGatewayDevice.DeviceInfo.*", { value: now });
}
