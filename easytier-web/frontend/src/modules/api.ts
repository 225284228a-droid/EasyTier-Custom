import axios, { AxiosError, AxiosInstance, AxiosResponse, InternalAxiosRequestConfig, type AxiosRequestConfig } from 'axios';
import { type Api, NetworkTypes, Utils, Capabilities, LocalConfigs } from 'easytier-frontend-lib';
import { Md5 } from 'ts-md5';
import { ref } from 'vue';
import { apiPersistenceScope } from './persistenceScope';

export interface ValidateConfigResponse {
    toml_config: string;
}

export interface OidcConfigResponse {
    enabled: boolean;
}

// 定义接口返回的数据结构
export interface LoginResponse {
    success: boolean;
    message: string;
}

export interface RegisterResponse {
    success: boolean;
    message: string;
}

// 定义请求体数据结构
export interface Credential {
    username: string;
    password: string;
}

export interface RegisterData {
    credentials: Credential;
    captcha: string;
}

export interface Summary {
    device_count: number;
}

export interface ListNetworkInstanceIdResponse {
    running_inst_ids: Array<Utils.UUID>,
    disabled_inst_ids: Array<Utils.UUID>,
    runtime_capabilities?: string[],
    support_local_config_revision?: boolean,
}

export interface GenerateConfigRequest {
    config: NetworkTypes.NetworkConfig;
}

export interface GenerateConfigResponse {
    toml_config?: string;
    error?: string;
}

export interface ParseConfigRequest {
    toml_config: string;
}

export interface ParseConfigResponse {
    config?: NetworkTypes.NetworkConfig;
    error?: string;
}

export type ReadRequestOptions = Pick<AxiosRequestConfig, 'timeout' | 'signal'>;

export interface CentralNetworkSettings {
    display_name: string;
    network_name?: string | null;
    networking_method: string;
    public_server_url?: string | null;
    peer_urls: string[];
    virtual_cidr?: string | null;
    secure_mode?: boolean;
}

export interface CentralNetworkSummary {
    network_id: string;
    display_name: string;
    network_name: string;
    networking_method: string;
    virtual_cidr?: string | null;
    secure_mode?: boolean;
    member_count: number;
    online_member_count: number;
}

export interface CentralNetworkDetail extends CentralNetworkSummary {
    network_secret: string;
    virtual_cidr?: string | null;
    public_server_url?: string | null;
    peer_urls: string[];
}

export interface CentralNetworkMember {
    member_id: string;
    device_id: string;
    hostname: string | null;
    hostname_override: string | null;
    alias?: string | null;
    virtual_ipv4: string | null;
    allocated_ipv4?: string | null;
    online: boolean;
    running: boolean | null;
    runtime_virtual_ipv4: string | null;
    version: string | null;
    error_msg: string | null;
    has_override?: boolean;
    proxy_cidrs?: string[];
    temporary?: boolean;
    credential_id?: string | null;
    credential_expiry_unix?: number | null;
}

export interface GatewayInfo {
    enabled: boolean;
    peer_url?: string;
    relay_data: boolean;
}

export interface NodeRouteInfo {
    peer_id: number;
    hostname: string;
    ipv4_addr?: { address?: { addr?: number }, network_length?: number } | null;
    cost: number;
    path_latency: number;
    proxy_cidrs: string[];
    version: string;
    next_hop_peer_id: number;
}

export interface NodePeerConn {
    conn_id: string;
    tunnel?: { tunnel_type?: string, local_addr?: any, remote_addr?: any } | null;
    stats?: { latency_us?: number | string, rx_bytes?: number | string, tx_bytes?: number | string,
        estimated_rx_bps?: number | string, estimated_tx_bps?: number | string, bandwidth_estimate_version?: number | string,
        current_rx_bps?: number | string, current_tx_bps?: number | string } | null;
    loss_rate?: number;
    link_loss_rate?: number | string;
    is_closed?: boolean;
}

export interface NodePeerInfo {
    peer_id: number;
    conns: NodePeerConn[];
    default_conn_id?: Utils.UUID | string;
}

export interface NodeAclRuleStat {
    rule?: { name?: string };
    stat?: { packet_count?: number, byte_count?: number };
}

export interface NetworkCredential {
    credential_id: string;
    credential_secret: string;
    expiry_unix: number;
    reusable: boolean;
    online_peers: TemporaryPeer[];
}

/// A device currently online through a credential; `credential_id` is null
/// when it matches no stored credential anymore (e.g. revoked mid-flight).
export interface TemporaryPeer {
    peer_id: number;
    credential_id: string | null;
    credential_expiry_unix: number | null;
    hostname: string | null;
    ipv4: string | null;
    version: string | null;
}

export interface BlockedDevice {
    id: string;
    user_id: number;
    hostname: string;
    alias?: string | null;
    blocked_time: string;
    attempt_count: number;
    last_attempt_time?: string | null;
}

export interface ConsoleInfo {
    username: string;
    config_server_protocol: string;
    config_server_port: number;
    /// Operator-configured address for the enrollment command; absent when the
    /// dashboard should use the browser origin.
    config_server_host?: string | null;
    webhook_auth: boolean;
}

/** The settings peers must share; the others keep each member's value. */
export interface MeshCoreChange {
    network_name?: string;
    network_secret?: string;
    secure_mode?: boolean;
    disable_encryption?: boolean;
    /** An empty string selects the default algorithm. */
    encryption_algorithm?: string;
    /** The name each member's configuration shows; empty shows the network name. */
    display_name?: string;
    /** The network's IPv4 subnet: static members keep their host parts, DHCP members follow. */
    virtual_subnet?: string;
}

export type MeshSyncStatus = 'saved' | 'unchanged' | 'pending' | 'conflict' | 'locked' | 'failed';

export interface MeshSyncResult {
    device_id: string;
    instance_id: string;
    status: MeshSyncStatus;
    message?: string;
}

/** A network instance the console has seen on a device. */
export interface MeshMember {
    device_id: string;
    instance_id: string;
    network_name: string;
    display_name?: string | null;
    online: boolean;
    pending: boolean;
    sync_at?: number | null;
    credential: boolean;
    /** Batch edits from this console leave its advanced settings and access control alone. */
    locked?: boolean;
    /** Its expected advanced settings: what it will hold once pending edits are applied, offline members included. */
    advanced?: MeshAdvancedValues;
    /** Its static address with the prefix; DHCP members have none. */
    virtual_ipv4?: string | null;
}

/** The core settings of a network as the console knows them. */
export interface MeshCoreSettings {
    network_name: string;
    network_secret?: string | null;
    secure_mode: boolean;
    disable_encryption: boolean;
    encryption_algorithm?: string | null;
    display_name?: string | null;
    /** The network's subnet, e.g. 10.126.126.0/24, when it is known. */
    virtual_ipv4?: string | null;
}

/**
 * Advanced settings by field; null leaves a setting at the core's default.
 * On a member view these are its expected values: what it holds once
 * pending edits are applied, offline members included.
 */
export type MeshAdvancedValues = Record<string, boolean | number | string | null>;

export type MeshAclAction = 'allow' | 'deny';
export type MeshAclProtocol = 'tcp' | 'udp' | 'icmp' | 'icmpv6' | 'any';

export interface MeshAclProtocolTarget {
    protocol: MeshAclProtocol;
    ports: string[];
    stateful: boolean;
}

/** Who a rule matches: everyone, a group, or one permanent member by instance. */
export type MeshAclPeer =
    | { type: 'all' }
    | { type: 'group'; name: string }
    | { type: 'device'; instance_id: string }
    /** A source address, for clients this console does not manage. */
    | { type: 'address'; cidr: string };

export type MeshAclTarget = Exclude<MeshAclPeer, { type: 'address' }> | { type: 'subnet'; cidrs: string[] };

export interface MeshAclRule {
    id: string;
    name: string;
    enabled: boolean;
    action: MeshAclAction;
    sources: MeshAclPeer[];
    destinations: MeshAclTarget[];
    protocols: MeshAclProtocolTarget[];
}

export interface MeshAclGroup {
    name: string;
    /** Permanent members by instance id, temporary devices by credential group. */
    members: string[];
}

/** A network's access control, held identically by every permanent member. */
export interface MeshNetworkAcl {
    default_action: MeshAclAction;
    groups: MeshAclGroup[];
    rules: MeshAclRule[];
}

export interface MeshAclMemberStatus {
    device_id: string;
    instance_id: string;
    /** Holds the network's rules as they are now. */
    in_sync: boolean;
    /** Its own inbound chain comes first, so its default action applies instead. */
    own_default: boolean;
}

export interface MeshAclTemporaryMember {
    member_id: string;
    device_id: string;
    hostname?: string | null;
    /** The credential group rules name it by. */
    group: string;
}

export interface MeshNetworkAclView {
    acl: MeshNetworkAcl | null;
    members: MeshAclMemberStatus[];
    temporary: MeshAclTemporaryMember[];
}

/** What a device receives when it joins, besides the core settings. */
export interface MeshPreset {
    peers: string[];
    listeners: string[];
    advanced: MeshAdvancedValues;
}

export interface MeshNetworkView {
    network_name: string;
    core: MeshCoreSettings;
    preset: MeshPreset;
    auto_join: boolean;
}

export interface CreateMeshNetworkRequest {
    network_name: string;
    display_name?: string;
    /** Unset generates one; an empty secret is rejected. */
    network_secret?: string;
    secure_mode?: boolean;
    preset?: MeshPreset;
    /** The network's IPv4 subnet; unset leaves DHCP at its default. */
    virtual_subnet?: string;
    devices?: string[];
}

export interface MeshJoinResult {
    device_id: string;
    instance_id?: string;
    status: MeshSyncStatus;
    message?: string;
}

export class ApiClient {
    private client: AxiosInstance;
    private authFailedCb: Function | undefined;
    private account = ref<string>();
    private apiRoot: string;
    private machineCapabilities = new Map<string, string[]>();
    public get persistenceScope(): string {
        return apiPersistenceScope(this.apiRoot, this.account.value, typeof location === 'undefined' ? 'http://localhost/' : location.href);
    }
    public set_authenticated_account(username?: string): void {
        if (this.account.value !== username) this.machineCapabilities.clear();
        this.account.value = username;
    }

    constructor(baseUrl: string, authFailedCb: Function | undefined = undefined) {
        this.apiRoot = baseUrl.replace(/\/+$/, '') + '/api/v1';
        this.client = axios.create({
            baseURL: baseUrl.replace(/\/+$/, '') + '/api/v1',
            withCredentials: true, // 如果需要支持跨域携带cookie
            headers: {
                'Content-Type': 'application/json',
            },
        });
        this.authFailedCb = authFailedCb;

        // 添加请求拦截器
        this.client.interceptors.request.use((config: InternalAxiosRequestConfig) => {
            return config;
        }, (error: any) => {
            return Promise.reject(error);
        });

        // 添加响应拦截器
        this.client.interceptors.response.use((response: AxiosResponse) => {
            console.debug('Axios Response:', response);
            return response.data; // 假设服务器返回的数据都在data属性中
        }, (error: any) => {
            if (error.response) {
                let response: AxiosResponse = error.response;
                if (response.status == 401) {
                    this.set_authenticated_account();
                    console.error('Unauthorized:', response.data);
                    this.authFailedCb?.();
                } else {
                    // 请求已发出，但是服务器响应的状态码不在2xx范围
                    console.error('Response Error:', error.response.data);
                }
            } else if (error.request) {
                // 请求已发出，但是没有收到响应
                console.error('Request Error:', error.request);
            } else {
                // 发生了一些问题导致请求未发出
                console.error('Error:', error.message);
            }
            return Promise.reject(error);
        });
    }

    // 注册
    public async register(data: RegisterData): Promise<RegisterResponse> {
        try {
            data.credentials.password = Md5.hashStr(data.credentials.password);
            const response = await this.client.post<RegisterResponse>('/auth/register', data);
            console.log("register response:", response);
            return { success: true, message: 'Register success', };
        } catch (error) {
            if (error instanceof AxiosError) {
                return { success: false, message: 'Failed to register, error: ' + JSON.stringify(error.response?.data), };
            }
            return { success: false, message: 'Unknown error, error: ' + error, };
        }
    }

    // 登录
    public async login(data: Credential): Promise<LoginResponse> {
        try {
            data.password = Md5.hashStr(data.password);
            const response = await this.client.post<any>('/auth/login', data);
            console.log("login response:", response);
            return { success: true, message: 'Login success', };
        } catch (error) {
            if (error instanceof AxiosError) {
                if (error.response?.status === 401) {
                    return { success: false, message: 'Invalid username or password', };
                } else {
                    return { success: false, message: 'Unknown error, status code: ' + error.response?.status, };
                }
            }
            return { success: false, message: 'Unknown error, error: ' + error, };
        }
    }

    public async logout() {
        await this.client.get('/auth/logout');
        this.set_authenticated_account();
        if (this.authFailedCb) {
            this.authFailedCb();
        }
    }

    public async change_password(new_password: string) {
        await this.client.put('/auth/password', { new_password: Md5.hashStr(new_password) });
    }

    public async check_login_status() {
        try {
            await this.client.get('/auth/check_login_status');
            return true;
        } catch (error) {
            return false;
        }
    }

    public async list_session() {
        const response = await this.client.get('/sessions');
        return response;
    }

    public async list_machines(options?: ReadRequestOptions): Promise<Array<any>> {
        const scope = this.persistenceScope;
        const response = await this.client.get<any, Record<string, Array<any>>>('/machines', options);
        for (const machine of scope === this.persistenceScope ? response.machines : []) {
            const id = Utils.UuidToStr(machine.info?.machine_id ?? machine.machine_id);
            this.machineCapabilities.set(id, machine.info?.runtime_capabilities ?? machine.runtime_capabilities ?? []);
        }
        return response.machines;
    }

    public async delete_machine(machine_id: string, block = false): Promise<undefined> {
        await this.client.delete(`/machines/${machine_id}`, { params: block ? { block: true } : {} });
    }

    public async update_machine_alias(machine_id: string, alias: string): Promise<undefined> {
        await this.client.put(`/machines/${machine_id}/alias`, { alias });
    }

    public async list_blocked_devices(): Promise<BlockedDevice[]> {
        const response = await this.client.get<any, { blocked: BlockedDevice[] }>('/blocked-devices');
        return response.blocked;
    }

    public async unblock_device(machine_id: string): Promise<undefined> {
        await this.client.delete(`/blocked-devices/${machine_id}`);
    }

    public async get_console_info(): Promise<ConsoleInfo> {
        const response = await this.client.get<any, ConsoleInfo>('/console-info');
        this.set_authenticated_account(response.username);
        return response;
    }

    public async get_summary(): Promise<Summary> {
        const response = await this.client.get<any, Summary>('/summary');
        return response;
    }

    public async collect_machine_network_info(machine_id: string, options?: ReadRequestOptions) {
        const response = await this.client.post<any, Api.CollectNetworkInfoResponse>(
            `/machines/${machine_id}/networks/info`,
            {},
            options,
        );
        return response.info?.map ?? {};
    }

    /** Network info of several machines in one request; each machine reports its own failure. */
    public async collect_topology_network_info(machine_ids: string[], options?: ReadRequestOptions) {
        const response = await this.client.post<any, {
            machines?: Record<string, { info?: Api.CollectNetworkInfoResponse; error?: string }>;
        }>('/topology/networks', { machine_ids }, options);
        return response.machines ?? {};
    }

    // --- Central networks ---

    public async list_networks(): Promise<CentralNetworkSummary[]> {
        const response = await this.client.get<any, { networks: CentralNetworkSummary[] }>('/networks');
        return response.networks;
    }

    public async create_network(settings: CentralNetworkSettings, network_secret?: string): Promise<CentralNetworkDetail> {
        return await this.client.post<any, CentralNetworkDetail>('/networks', {
            settings,
            network_secret,
        });
    }

    public async get_network(network_id: string): Promise<CentralNetworkDetail> {
        return await this.client.get<any, CentralNetworkDetail>(`/networks/${network_id}`);
    }

    public async update_network(network_id: string, settings: CentralNetworkSettings, network_secret?: string): Promise<CentralNetworkDetail> {
        return await this.client.patch<any, CentralNetworkDetail>(`/networks/${network_id}`, {
            settings,
            network_secret,
        });
    }

    public async delete_network(network_id: string): Promise<undefined> {
        await this.client.delete(`/networks/${network_id}`);
    }

    public async list_network_members(network_id: string): Promise<{ members: CentralNetworkMember[]; temporary_peers: TemporaryPeer[] }> {
        const response = await this.client.get<any, { members: CentralNetworkMember[]; temporary_peers?: TemporaryPeer[] }>(`/networks/${network_id}/members`);
        return { members: response.members, temporary_peers: response.temporary_peers ?? [] };
    }

    public async add_network_members(network_id: string, device_ids: string[], temporary = false, ttl_seconds?: number): Promise<undefined> {
        await this.client.post(`/networks/${network_id}/members`, { device_ids, temporary, ttl_seconds });
    }

    public async update_network_member(network_id: string, device_id: string, update: { hostname_override?: string | null, virtual_ipv4?: string | null, proxy_cidrs?: string[] }): Promise<CentralNetworkMember> {
        return await this.client.patch<any, CentralNetworkMember>(`/networks/${network_id}/members/${device_id}`, update);
    }

    public async remove_network_member(network_id: string, device_id: string): Promise<undefined> {
        await this.client.delete(`/networks/${network_id}/members/${device_id}`);
    }

    // --- Core settings of recognized networks ---

    public async list_mesh_members(): Promise<MeshMember[]> {
        const response = await this.client.get<any, { members: MeshMember[] }>('/mesh/members');
        return response.members;
    }

    /** Write core settings to every member the console knows; offline ones get them once on return. */
    public async apply_mesh_core(network_name: string, change: MeshCoreChange): Promise<MeshSyncResult[]> {
        const response = await this.client.post<any, { results: MeshSyncResult[] }>('/mesh/core', { network_name, change });
        return response.results;
    }

    public async list_mesh_networks(): Promise<MeshNetworkView[]> {
        const response = await this.client.get<any, { networks: MeshNetworkView[] }>('/mesh/networks');
        return response.networks;
    }

    public async get_mesh_network(network_name: string): Promise<MeshNetworkView> {
        return await this.client.get<any, MeshNetworkView>(`/mesh/networks/${encodeURIComponent(network_name)}`);
    }

    public async create_mesh_network(request: CreateMeshNetworkRequest): Promise<MeshJoinResult[]> {
        const response = await this.client.post<any, { results: MeshJoinResult[] }>('/mesh/networks', request);
        return response.results;
    }

    /** Forget the network: members keep their configurations and are paused. */
    public async delete_mesh_network(network_name: string): Promise<MeshSyncResult[]> {
        const response = await this.client.delete<any, { results: MeshSyncResult[] }>(`/mesh/networks/${encodeURIComponent(network_name)}`);
        return response.results;
    }

    public async save_mesh_preset(network_name: string, preset: MeshPreset): Promise<MeshNetworkView> {
        return await this.client.put<any, MeshNetworkView>(`/mesh/networks/${encodeURIComponent(network_name)}/preset`, preset);
    }

    public async set_mesh_auto_join(network_name: string, enabled: boolean): Promise<MeshNetworkView> {
        return await this.client.put<any, MeshNetworkView>(`/mesh/networks/${encodeURIComponent(network_name)}/auto-join`, { enabled });
    }

    public async join_mesh_devices(network_name: string, devices: string[]): Promise<MeshJoinResult[]> {
        const response = await this.client.post<any, { results: MeshJoinResult[] }>(`/mesh/networks/${encodeURIComponent(network_name)}/join`, { devices });
        return response.results;
    }

    /**
     * Remove one permanent member from one network. The configuration is
     * deleted at once when the device is online (or has none); an offline
     * device's console record is removed now and its configuration is deleted
     * when it next connects.
     */
    public async remove_mesh_member(network_name: string, device_id: string, instance_id: string): Promise<MeshSyncResult> {
        return await this.client.delete<any, MeshSyncResult>(`/mesh/networks/${encodeURIComponent(network_name)}/members/${device_id}/${instance_id}`);
    }

    /** Write the touched advanced settings to every unlocked member. */
    public async apply_mesh_advanced(network_name: string, change: MeshAdvancedValues): Promise<MeshSyncResult[]> {
        const response = await this.client.post<any, { results: MeshSyncResult[] }>('/mesh/advanced', { network_name, change });
        return response.results;
    }

    /** The network's access control, rebuilt from what its members hold. */
    public async get_mesh_network_acl(network_name: string): Promise<MeshNetworkAclView> {
        return await this.client.get<any, MeshNetworkAclView>(`/mesh/networks/${encodeURIComponent(network_name)}/acl`);
    }

    /** Write the network's access control to every unlocked member; null removes it. */
    public async set_mesh_network_acl(network_name: string, acl: MeshNetworkAcl | null): Promise<MeshSyncResult[]> {
        const response = await this.client.put<any, { results: MeshSyncResult[] }>(`/mesh/networks/${encodeURIComponent(network_name)}/acl`, { acl });
        return response.results;
    }

    public async set_mesh_lock(device_id: string, instance_id: string, locked: boolean): Promise<void> {
        await this.client.put(`/mesh/locks/${device_id}/${instance_id}`, { locked });
    }

    // --- Node runtime detail (per network instance, via proxy-rpc) ---

    public async get_node_routes(machine_id: string, inst_id: string): Promise<NodeRouteInfo[]> {
        const response = await this.client.post<any, { routes?: NodeRouteInfo[] }>(`/machines/${machine_id}/proxy-rpc`, {
            service_name: 'api.instance.PeerManageRpcService',
            method_name: 'list_route',
            payload: { instance: { id: Utils.StrToUuid(inst_id) } },
        });
        return response.routes ?? [];
    }

    public async get_node_peers(machine_id: string, inst_id: string): Promise<NodePeerInfo[]> {
        const response = await this.client.post<any, { peer_infos?: NodePeerInfo[] }>(`/machines/${machine_id}/proxy-rpc`, {
            service_name: 'api.instance.PeerManageRpcService',
            method_name: 'list_peer',
            payload: { instance: { id: Utils.StrToUuid(inst_id) } },
        });
        return response.peer_infos ?? [];
    }

    public async get_node_acl_stats(machine_id: string, inst_id: string): Promise<NodeAclRuleStat[]> {
        const response = await this.client.post<any, { acl_stats?: { rules?: NodeAclRuleStat[] } }>(`/machines/${machine_id}/proxy-rpc`, {
            service_name: 'api.instance.AclManageRpcService',
            method_name: 'get_acl_stats',
            payload: { instance: { id: Utils.StrToUuid(inst_id) } },
        });
        return response.acl_stats?.rules ?? [];
    }

    public async get_member_config(network_id: string, device_id: string): Promise<any> {
        return await this.client.get(`/networks/${network_id}/members/${device_id}/config`);
    }

    public async set_member_config(network_id: string, device_id: string, config: object): Promise<CentralNetworkMember> {
        const scope = this.persistenceScope;
        const [capabilities, existing] = await Promise.all([
            this.runtime_capabilities(device_id),
            this.get_member_config(network_id, device_id),
        ]);
        if (scope !== this.persistenceScope) throw new Error('Connection scope changed');
        Capabilities.assertLegacyConfigPreservable(existing, capabilities, true);
        return await this.client.put(`/networks/${network_id}/members/${device_id}/config`, { config: Capabilities.filterConfigPayload(config, capabilities) });
    }

    public async clear_member_config(network_id: string, device_id: string): Promise<undefined> {
        await this.client.delete(`/networks/${network_id}/members/${device_id}/config`);
    }

    /// Full TOML config of the member's instance (what `easytier-cli node
    /// config` prints), via proxy-rpc.
    public async get_node_toml_config(machine_id: string, inst_id: string): Promise<string> {
        const response = await this.client.post<any, { node_info?: { config?: string } }>(`/machines/${machine_id}/proxy-rpc`, {
            service_name: 'api.instance.PeerManageRpcService',
            method_name: 'show_node_info',
            payload: { instance: { id: Utils.StrToUuid(inst_id) } },
        });
        return response.node_info?.config ?? '';
    }

    /// Device-wide logger level (0=disabled .. 5=trace), via proxy-rpc.
    public async get_node_logger_level(machine_id: string): Promise<number> {
        const response = await this.client.post<any, { level?: number | string }>(`/machines/${machine_id}/proxy-rpc`, {
            service_name: 'api.logger.LoggerRpcService',
            method_name: 'get_logger_config',
            payload: {},
        });
        const level = response.level ?? 0;
        return typeof level === 'number' ? level
            : ['DISABLED', 'ERROR', 'WARNING', 'INFO', 'DEBUG', 'TRACE'].indexOf(level);
    }

    public async set_node_logger_level(machine_id: string, level: number): Promise<undefined> {
        await this.client.post(`/machines/${machine_id}/proxy-rpc`, {
            service_name: 'api.logger.LoggerRpcService',
            method_name: 'set_logger_config',
            payload: { level },
        });
    }

    /// Interface IPv4 addresses reported by the device (per instance),
    /// used to suggest selectable subnets in the member editor.
    public async get_node_interface_ips(machine_id: string, inst_id: string): Promise<number[]> {
        const response = await this.client.post<any, {
            node_info?: { ip_list?: { interface_ipv4s?: Array<{ addr?: number }> } },
        }>(`/machines/${machine_id}/proxy-rpc`, {
            service_name: 'api.instance.PeerManageRpcService',
            method_name: 'show_node_info',
            payload: { instance: { id: Utils.StrToUuid(inst_id) } },
        });
        return (response.node_info?.ip_list?.interface_ipv4s ?? [])
            .map(entry => entry.addr)
            .filter((addr): addr is number => addr != null);
    }

    public async list_credentials(network_id: string): Promise<NetworkCredential[]> {
        const response = await this.client.get<any, { credentials: NetworkCredential[] }>(`/networks/${network_id}/credentials`);
        return response.credentials;
    }

    public async generate_credential(network_id: string, ttl_seconds: number, reusable = true, credential_id?: string): Promise<NetworkCredential> {
        return await this.client.post<any, NetworkCredential>(`/networks/${network_id}/credentials`, {
            ttl_seconds,
            reusable,
            credential_id,
        });
    }

    public async revoke_credential(network_id: string, credential_id: string): Promise<undefined> {
        await this.client.delete(`/networks/${network_id}/credentials/${encodeURIComponent(credential_id)}`);
    }

    public async get_gateway_info(): Promise<GatewayInfo> {
        return await this.client.get<any, GatewayInfo>('/networks/gateway-info');
    }

    public captcha_url() {
        return this.client.defaults.baseURL + '/auth/captcha';
    }

    public async getOidcConfig(): Promise<OidcConfigResponse> {
        try {
            const response = await this.client.get<any, OidcConfigResponse>('/auth/oidc/config');
            return response;
        } catch (error) {
            return { enabled: false };
        }
    }

    public oidcLoginUrl() {
        return this.client.defaults.baseURL + '/auth/oidc/login';
    }

    public async runtime_capabilities(machine_id: string): Promise<string[]> {
        const scope = this.persistenceScope;
        if (!this.machineCapabilities.has(machine_id)) await this.list_machines({ timeout: 8_000 });
        if (scope !== this.persistenceScope) throw new Error('Connection scope changed');
        return this.machineCapabilities.get(machine_id) ?? [];
    }

    public async import_derp_map(source: string): Promise<string[]> {
        try {
            return await this.client.post<unknown, string[]>('/derp-map', { source });
        } catch (error) {
            if (axios.isAxiosError(error) && error.response) {
                throw error.response.status === 413 ? 'too_large' : error.response.data;
            }
            throw error;
        }
    }

    public get_remote_client(machine_id: string): Api.RemoteClient {
        return new WebRemoteClient(machine_id, this.client, () => this.runtime_capabilities(machine_id), () => this.persistenceScope, this);
    }
}

class WebRemoteClient implements Api.RemoteClient {
    private machine_id: string;
    private client: AxiosInstance;

    private capabilities?: string[];
    private readonly persistedConfigs = new Map<string, NetworkTypes.NetworkConfig>();
    private knownInstanceIds = new Set<string>();
    private readonly boundScope: string;
    public get scope(): string { return this.scopeSource(); }
    constructor(machine_id: string, client: AxiosInstance, private capabilitySource: () => Promise<string[]>, private scopeSource: () => string, private maps: Api.DerpMapApi) {
        this.machine_id = machine_id;
        this.client = client;
        this.boundScope = this.scope;
    }
    private ensureScope(): void {
        if (this.boundScope !== this.scope) throw new Error('Connection scope changed');
    }
    private async config_payload(config: NetworkTypes.NetworkConfig, writing = false): Promise<NetworkTypes.NetworkConfig> {
        const scope = this.scope;
        this.ensureScope();
        if (this.capabilities === undefined) await this.list_network_instance_ids();
        if (writing && this.knownInstanceIds.has(config.instance_id) && !this.persistedConfigs.has(config.instance_id)) {
            await this.get_network_config(config.instance_id);
        }
        if (scope !== this.scope) throw new Error('Connection scope changed');
        if (writing) Capabilities.assertLegacyConfigPreservable(this.persistedConfigs.get(config.instance_id), this.capabilities ?? []);
        return NetworkTypes.toBackendNetworkConfig(config, this.capabilities ?? []);
    }
    async observe_local_configs(): Promise<LocalConfigs.LocalConfigSnapshot> {
        return await this.client.get(`/machines/${this.machine_id}/local-configs`);
    }
    async patch_local_config(request: LocalConfigs.LocalConfigPatchRequest): Promise<LocalConfigs.LocalConfigSnapshot | LocalConfigs.LocalConfigPatchResult> {
        this.ensureScope();
        Capabilities.assertPatchCapabilities(request.config ?? {}, request.field_mask, this.capabilities ?? []);
        return await this.client.post(`/machines/${this.machine_id}/local-configs/patch`, { ...request, inst_id: Utils.StrToUuid(request.inst_id) });
    }
    import_derp_map(source: string): Promise<string[]> {
        return this.maps.import_derp_map(source);
    }
    async validate_config(config: NetworkTypes.NetworkConfig): Promise<Api.ValidateConfigResponse> {
        const response = await this.client.post<NetworkTypes.NetworkConfig, ValidateConfigResponse>(`/machines/${this.machine_id}/validate-config`, {
            config: await this.config_payload(config),
        });
        return response;
    }
    async run_network(config: NetworkTypes.NetworkConfig, save: boolean): Promise<undefined> {
        await this.client.post<string>(`/machines/${this.machine_id}/networks`, {
            config: await this.config_payload(config, true),
            save: save
        });
    }
    async get_network_info(inst_id: string): Promise<NetworkTypes.NetworkInstanceRunningInfo | undefined> {
        const response = await this.client.get<any, Api.CollectNetworkInfoResponse>('/machines/' + this.machine_id + '/networks/info/' + inst_id);
        return response.info?.map?.[inst_id];
    }
    async get_vpn_portal_info(inst_id: string): Promise<NetworkTypes.VpnPortalInfo | undefined> {
        const response = await this.client.post<any, { vpn_portal_info?: NetworkTypes.VpnPortalInfo }>(
            `/machines/${this.machine_id}/proxy-rpc`,
            {
                service_name: 'api.instance.VpnPortalRpcService',
                method_name: 'get_vpn_portal_info',
                payload: {
                    instance: {
                        id: Utils.StrToUuid(inst_id),
                    },
                },
            },
        );
        return response.vpn_portal_info
            ? NetworkTypes.normalizeVpnPortalInfo(response.vpn_portal_info)
            : undefined;
    }
    async patch_vpn_portal_clients(inst_id: string, patches: Array<Record<string, any>>): Promise<undefined> {
        this.ensureScope();
        await this.client.patch(
            `/machines/${this.machine_id}/networks/${inst_id}/vpn-portal-clients`,
            { patches },
        );
    }
    async add_vpn_portal_client(inst_id: string, client: { name: string, virtual_ip: string, groups: string[] }): Promise<undefined> {
        await this.patch_vpn_portal_clients(inst_id, [{
            action: 'ADD',
            client,
        }]);
    }
    async remove_vpn_portal_client(inst_id: string, name: string): Promise<undefined> {
        await this.patch_vpn_portal_clients(inst_id, [{
            action: 'REMOVE',
            client: { name, virtual_ip: '', groups: [] },
        }]);
    }
    async clear_vpn_portal_clients(inst_id: string): Promise<undefined> {
        await this.patch_vpn_portal_clients(inst_id, [{ action: 'CLEAR' }]);
    }
    async list_network_instance_ids(): Promise<Api.ListNetworkInstanceIdResponse> {
        const scope = this.scope;
        const response = await this.client.get<any, ListNetworkInstanceIdResponse>('/machines/' + this.machine_id + '/networks');
        const capabilities = response.runtime_capabilities ?? await this.capabilitySource();
        if (scope !== this.scope) throw new Error('Connection scope changed');
        this.capabilities = capabilities;
        this.knownInstanceIds = new Set([...(response.running_inst_ids ?? []), ...(response.disabled_inst_ids ?? [])].map(id => typeof id === 'string' ? id : Utils.UuidToStr(id)));
        return { ...response, runtime_capabilities: this.capabilities };
    }
    async delete_network(inst_id: string, expectedRevision?: string): Promise<undefined> {
        this.ensureScope();
        await this.client.delete<string>(`/machines/${this.machine_id}/networks/${inst_id}`, { params: { expected_revision: expectedRevision } });
    }
    async update_network_instance_state(inst_id: string, disabled: boolean, expectedRevision?: string): Promise<undefined> {
        this.ensureScope();
        await this.client.put<string>('/machines/' + this.machine_id + '/networks/' + inst_id, {
            disabled: disabled,
            expected_revision: expectedRevision,
        });
    }
    async save_config(config: NetworkTypes.NetworkConfig): Promise<undefined> {
        await this.client.put(`/machines/${this.machine_id}/networks/config/${config.instance_id}`, {
            config: await this.config_payload(config, true)
        });
    }
    async get_network_config(inst_id: string): Promise<NetworkTypes.NetworkConfig> {
        const scope = this.scope;
        const response = await this.client.get<any, NetworkTypes.NetworkConfig>('/machines/' + this.machine_id + '/networks/config/' + inst_id);
        if (scope !== this.scope) throw new Error('Connection scope changed');
        this.persistedConfigs.set(inst_id, structuredClone(response));
        return NetworkTypes.normalizeNetworkConfig(response);
    }
    async generate_config(config: NetworkTypes.NetworkConfig): Promise<Api.GenerateConfigResponse> {
        try {
            const response = await this.client.post<any, GenerateConfigResponse>('/generate-config', {
                config: await this.config_payload(config)
            });
            return response;
        } catch (error) {
            if (error instanceof AxiosError) {
                return { error: error.response?.data };
            }
            return { error: 'Unknown error: ' + error };
        }
    }
    async parse_config(toml_config: string): Promise<Api.ParseConfigResponse> {
        try {
            const response = await this.client.post<any, ParseConfigResponse>('/parse-config', { toml_config });
            if (response.config) {
                response.config = NetworkTypes.normalizeNetworkConfig(response.config);
            }
            return response;
        } catch (error) {
            if (error instanceof AxiosError) {
                return { error: error.response?.data };
            }
            return { error: 'Unknown error: ' + error };
        }
    }
    async get_network_metas(instance_ids: string[]): Promise<Api.GetNetworkMetasResponse> {
        const response = await this.client.post<any, Api.GetNetworkMetasResponse>(`/machines/${this.machine_id}/networks/metas`, {
            instance_ids: instance_ids
        });
        return response;
    }
}

export default ApiClient;
