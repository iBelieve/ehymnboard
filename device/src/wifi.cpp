/*
 * eHymnBoard device firmware
 * Copyright (C) 2025-2026  Michael Spencer <sonrisesoftware@gmail.com>

 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.

 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.

 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include "wifi.h"

#include <algorithm>
#include <map>
#include <optional>
#include <string>
#include <vector>

#include "config_store.h"
#include "console.h"
#include "long_watchdog.h"
#include "pico/cyw43_arch.h"
#include "pico/stdlib.h"
#include "utils.h"

// The build's networks, for a board whose config has none. A build without
// them (EHYMNBOARD_BUILD_NETWORKS off) joins only the networks in the board's
// config.
#ifdef EHYMNBOARD_BUILD_NETWORKS
#include "secrets.h"
#else
static const std::map<std::string, std::string> WIFI_SSIDS;
#endif

std::vector<device_config::Network> build_networks()
{
    std::vector<device_config::Network> networks;
    networks.reserve(WIFI_SSIDS.size());
    for (const auto &[ssid, passphrase] : WIFI_SSIDS)
    {
        networks.push_back({ssid, passphrase});
    }
    return networks;
}

namespace
{

int on_wifi_scan_complete(void *env, const cyw43_ev_scan_result_t *result);

struct WiFiScanResult
{
    std::string ssid;
    uint8_t bssid[6] = {};
    int16_t rssi;

    // The SSID isn't NUL-terminated when it's the full 32 bytes, so use its length.
    explicit WiFiScanResult(const cyw43_ev_scan_result_t *result)
        : ssid(reinterpret_cast<const char *>(result->ssid), std::min<size_t>(result->ssid_len, sizeof(result->ssid))),
          rssi(result->rssi)
    {
        memcpy(bssid, result->bssid, sizeof(bssid));
    }
};

class WiFiScan
{
  public:
    void run()
    {
        printf("Starting WiFi scan...\n");
        cyw43_wifi_scan_options_t opts = {};

        cyw43_wifi_scan(&cyw43_state, &opts, this, on_wifi_scan_complete);

        while (cyw43_wifi_scan_active(&cyw43_state))
        {
            printf(" -> Waiting for scan to complete...\n");
            console_sleep_ms(1000);
        }

        std::sort(results.begin(), results.end(), [](const WiFiScanResult &a, const WiFiScanResult &b) {
            return a.rssi > b.rssi; // stronger signal first
        });
        printf("WiFi scan complete. Results:\n");

        for (const auto &result : results)
        {
            printf("- %-32s   rssi: %d\n", result.ssid.c_str(), result.rssi);
        }
    }

    std::vector<WiFiScanResult> results;
};

int on_wifi_scan_complete(void *env, const cyw43_ev_scan_result_t *result)
{
    if (result == nullptr)
    {
        printf("Scan result is null\n");
        return 0;
    }

    assert(env);
    WiFiScan *scan = (WiFiScan *)env;

    WiFiScanResult scan_result(result);

    if (scan_result.ssid.empty())
    {
        printf(" -> Skipping empty SSID\n");
        return 0;
    }

    printf(" -> Found SSID: %s, MAC: %02x:%02x:%02x:%02x:%02x:%02x, RSSI: %d\n", scan_result.ssid.c_str(),
           scan_result.bssid[0], scan_result.bssid[1], scan_result.bssid[2], scan_result.bssid[3], scan_result.bssid[4],
           scan_result.bssid[5], scan_result.rssi);

    const auto existingResult =
        std::find_if(scan->results.begin(), scan->results.end(),
                     [&scan_result](const WiFiScanResult &r) { return r.ssid == scan_result.ssid; });

    if (existingResult != scan->results.end())
    {
        // Update the existing result if the new one has a stronger signal
        if (scan_result.rssi > existingResult->rssi)
        {
            memcpy(existingResult->bssid, scan_result.bssid, sizeof(scan_result.bssid));
            existingResult->rssi = scan_result.rssi;
        }
    }
    else
    {
        scan->results.push_back(scan_result);
    }

    return 0;
}

// The passphrase of a network the board may join, if it's one: the config's
// networks, or the build's if the config has none
std::optional<std::string> passphrase_for(const std::string &ssid)
{
    const auto &networks = board_config().networks;
    if (!networks.empty())
    {
        const auto network = std::find_if(networks.begin(), networks.end(),
                                          [&ssid](const device_config::Network &n) { return n.ssid == ssid; });
        if (network == networks.end())
        {
            return std::nullopt;
        }
        return network->passphrase;
    }
    const auto entry = WIFI_SSIDS.find(ssid);
    if (entry == WIFI_SSIDS.end())
    {
        return std::nullopt;
    }
    return entry->second;
}

// Joins an access point as cyw43_arch_wifi_connect_bssid_timeout_ms() does,
// but takes console commands while it waits
int join(const std::string &ssid, const uint8_t *bssid, const std::string &passphrase, uint32_t timeout_ms)
{
    const auto until = make_timeout_time_ms(timeout_ms);
    int err = cyw43_arch_wifi_connect_bssid_async(ssid.c_str(), bssid, passphrase.c_str(), CYW43_AUTH_WPA2_AES_PSK);
    while (err == 0)
    {
        const int status = cyw43_tcpip_link_status(&cyw43_state, CYW43_ITF_STA);
        if (status == CYW43_LINK_UP)
        {
            return PICO_OK;
        }
        if (status == CYW43_LINK_BADAUTH)
        {
            return PICO_ERROR_BADAUTH;
        }
        if (status == CYW43_LINK_FAIL)
        {
            return PICO_ERROR_CONNECT_FAILED;
        }
        if (time_reached(until))
        {
            return PICO_ERROR_TIMEOUT;
        }
        // No network (yet): keep trying, as the SDK does
        if (status == CYW43_LINK_NONET)
        {
            err = cyw43_arch_wifi_connect_bssid_async(ssid.c_str(), bssid, passphrase.c_str(), CYW43_AUTH_WPA2_AES_PSK);
        }
        console_sleep_ms(10);
    }
    return err;
}

void report_join_failure(const std::string &ssid, int res)
{
    switch (res)
    {
    case PICO_ERROR_BADAUTH:
        printf("- Bad auth for %s\n", ssid.c_str());
        break;
    case PICO_ERROR_TIMEOUT:
        printf("- Timeout connecting to %s\n", ssid.c_str());
        break;
    case PICO_ERROR_CONNECT_FAILED:
        printf("- Connection failed for %s\n", ssid.c_str());
        break;
    default:
        printf("- Unknown error connecting to %s: %d\n", ssid.c_str(), res);
        break;
    }
}

// Tries an access point a few times; returns whether the board joined it
bool try_access_point(const WiFiScanResult &result, const std::string &passphrase)
{
    // Never the passphrase: the log goes to whoever's at the USB port
    printf("Trying to connect to SSID %s (MAC %02x:%02x:%02x:%02x:%02x:%02x)\n", result.ssid.c_str(), result.bssid[0],
           result.bssid[1], result.bssid[2], result.bssid[3], result.bssid[4], result.bssid[5]);

    for (int i = 0; i < 5; i++)
    {
        long_watchdog_update();

        const int res = join(result.ssid, result.bssid, passphrase, 30000);
        if (res == PICO_OK)
        {
            printf("- Connected to %s\n", result.ssid.c_str());
            return true;
        }
        report_join_failure(result.ssid, res);

        console_sleep_ms(1000);
        printf("- Retrying connection...\n");
    }
    return false;
}

} // namespace

void setup_wifi()
{
    // Initialise the Wi-Fi chip
    if (cyw43_arch_init())
    {
        printf("WiFi init failed\n");
        stall_spin();
    }

    // Enable wifi station
    cyw43_arch_enable_sta_mode();

    while (true)
    {
        long_watchdog_update();

        WiFiScan wifi_scan;
        wifi_scan.run();

        bool found_ssid = false;

        // Each time round, so networks added over the console meanwhile count
        for (const auto &result : wifi_scan.results)
        {
            const auto passphrase = passphrase_for(result.ssid);
            if (!passphrase)
            {
                continue;
            }
            found_ssid = true;
            if (try_access_point(result, *passphrase))
            {
                return;
            }
        }

        long_watchdog_update();

        if (found_ssid)
        {
            printf("All attempts to connect to known SSIDs failed. Sleeping for 30s then rescanning...\n");
        }
        else
        {
            printf("No known SSIDs found. Sleeping for 30s then rescanning...\n");
        }
        console_sleep_ms(30 * 1000);
    }
}
