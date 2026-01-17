/**
 * ST Phone System - IndexedDB Storage Layer
 * localforage를 사용하여 IndexedDB에 데이터를 저장합니다.
 * 기존 localStorage 데이터를 자동으로 마이그레이션합니다.
 * 
 * GitHub: phone-test
 */

window.STPhone = window.STPhone || {};

window.STPhone.Storage = (function() {
    'use strict';

    const DB_NAME = 'STPhoneSystem';
    const STORE_NAME = 'phone_data';
    const DB_VERSION = 1;
    const PREFIX = '📱 [ST Phone Storage]';

    // 메모리 캐시 (동기 API 지원용)
    let memoryCache = {};
    let db = null;
    let isInitialized = false;
    let initPromise = null;
    let pendingWrites = new Map(); // 지연 쓰기용

    // 디바운스 타이머
    let writeDebounceTimer = null;
    const WRITE_DEBOUNCE_MS = 300;

    function log(message, ...args) {
        console.log(`${PREFIX} ${message}`, ...args);
    }

    function error(message, ...args) {
        console.error(`${PREFIX} ERROR: ${message}`, ...args);
    }

    /**
     * IndexedDB 초기화
     */
    function initDB() {
        if (initPromise) return initPromise;

        initPromise = new Promise((resolve, reject) => {
            if (db) {
                resolve(db);
                return;
            }

            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onerror = (event) => {
                error('IndexedDB 열기 실패:', event.target.error);
                reject(event.target.error);
            };

            request.onsuccess = (event) => {
                db = event.target.result;
                log('IndexedDB 연결 성공');
                resolve(db);
            };

            request.onupgradeneeded = (event) => {
                const database = event.target.result;
                if (!database.objectStoreNames.contains(STORE_NAME)) {
                    database.createObjectStore(STORE_NAME, { keyPath: 'key' });
                    log('ObjectStore 생성됨:', STORE_NAME);
                }
            };
        });

        return initPromise;
    }

    /**
     * localStorage에서 데이터 마이그레이션
     */
    async function migrateFromLocalStorage() {
        const migrationKey = 'st_phone_migration_complete_v2';
        
        // 이미 마이그레이션 완료되었는지 확인
        try {
            const migrationDone = await getItemFromDB(migrationKey);
            if (migrationDone) {
                log('마이그레이션 이미 완료됨');
                return;
            }
        } catch (e) {
            // 무시하고 계속 진행
        }

        log('localStorage에서 IndexedDB로 마이그레이션 시작...');

        const keysToMigrate = [];
        
        // st_phone_ 접두사를 가진 모든 키 찾기
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith('st_phone_')) {
                keysToMigrate.push(key);
            }
        }

        let migratedCount = 0;
        for (const key of keysToMigrate) {
            try {
                const value = localStorage.getItem(key);
                if (value !== null) {
                    // 메모리 캐시에 저장
                    memoryCache[key] = value;
                    // IndexedDB에 저장
                    await setItemToDB(key, value);
                    migratedCount++;
                }
            } catch (e) {
                error(`키 "${key}" 마이그레이션 실패:`, e);
            }
        }

        // 마이그레이션 완료 표시
        await setItemToDB(migrationKey, 'true');
        
        log(`마이그레이션 완료: ${migratedCount}개 항목`);
    }

    /**
     * IndexedDB에서 모든 데이터를 메모리 캐시로 로드
     */
    async function loadAllToCache() {
        try {
            await initDB();
            
            return new Promise((resolve, reject) => {
                const transaction = db.transaction([STORE_NAME], 'readonly');
                const store = transaction.objectStore(STORE_NAME);
                const request = store.getAll();

                request.onsuccess = (event) => {
                    const items = event.target.result || [];
                    items.forEach(item => {
                        if (item.key && item.key.startsWith('st_phone_')) {
                            memoryCache[item.key] = item.value;
                        }
                    });
                    log(`캐시 로드 완료: ${items.length}개 항목`);
                    resolve();
                };

                request.onerror = (event) => {
                    error('캐시 로드 실패:', event.target.error);
                    reject(event.target.error);
                };
            });
        } catch (e) {
            error('캐시 로드 중 오류:', e);
        }
    }

    /**
     * IndexedDB에 단일 항목 저장
     */
    function setItemToDB(key, value) {
        return new Promise((resolve, reject) => {
            if (!db) {
                reject(new Error('DB not initialized'));
                return;
            }

            const transaction = db.transaction([STORE_NAME], 'readwrite');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.put({ key, value });

            request.onsuccess = () => resolve();
            request.onerror = (event) => reject(event.target.error);
        });
    }

    /**
     * IndexedDB에서 단일 항목 가져오기
     */
    function getItemFromDB(key) {
        return new Promise((resolve, reject) => {
            if (!db) {
                reject(new Error('DB not initialized'));
                return;
            }

            const transaction = db.transaction([STORE_NAME], 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.get(key);

            request.onsuccess = (event) => {
                const result = event.target.result;
                resolve(result ? result.value : null);
            };
            request.onerror = (event) => reject(event.target.error);
        });
    }

    /**
     * IndexedDB에서 항목 삭제
     */
    function removeItemFromDB(key) {
        return new Promise((resolve, reject) => {
            if (!db) {
                reject(new Error('DB not initialized'));
                return;
            }

            const transaction = db.transaction([STORE_NAME], 'readwrite');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.delete(key);

            request.onsuccess = () => resolve();
            request.onerror = (event) => reject(event.target.error);
        });
    }

    /**
     * 지연 쓰기 처리 (배치)
     */
    function flushPendingWrites() {
        if (pendingWrites.size === 0) return;

        const writes = new Map(pendingWrites);
        pendingWrites.clear();

        writes.forEach((value, key) => {
            if (value === null) {
                removeItemFromDB(key).catch(e => error(`삭제 실패 (${key}):`, e));
            } else {
                setItemToDB(key, value).catch(e => error(`저장 실패 (${key}):`, e));
            }
        });
    }

    /**
     * 디바운스된 쓰기 스케줄
     */
    function scheduleWrite(key, value) {
        pendingWrites.set(key, value);

        if (writeDebounceTimer) {
            clearTimeout(writeDebounceTimer);
        }

        writeDebounceTimer = setTimeout(() => {
            flushPendingWrites();
        }, WRITE_DEBOUNCE_MS);
    }

    // ========== Public API (동기식, localStorage 호환) ==========

    /**
     * 항목 가져오기 (동기, 캐시에서)
     * @param {string} key 
     * @returns {string|null}
     */
    function getItem(key) {
        // 메모리 캐시에서 먼저 확인
        if (key in memoryCache) {
            return memoryCache[key];
        }
        
        // 캐시에 없으면 localStorage에서 확인 (폴백 및 마이그레이션 전)
        try {
            const value = localStorage.getItem(key);
            if (value !== null) {
                // 메모리 캐시에 추가하고 IndexedDB에 비동기 저장
                memoryCache[key] = value;
                scheduleWrite(key, value);
            }
            return value;
        } catch (e) {
            return null;
        }
    }

    /**
     * 항목 저장 (동기적으로 캐시에 저장, 비동기적으로 IndexedDB에 저장)
     * @param {string} key 
     * @param {string} value 
     */
    function setItem(key, value) {
        // 메모리 캐시에 즉시 저장
        memoryCache[key] = value;
        
        // localStorage에도 저장 (폴백)
        try {
            localStorage.setItem(key, value);
        } catch (e) {
            // localStorage 용량 초과시 무시 (IndexedDB에 저장됨)
            if (e.name === 'QuotaExceededError') {
                log('localStorage 용량 초과, IndexedDB만 사용');
            }
        }
        
        // IndexedDB에 비동기 저장 (디바운스)
        scheduleWrite(key, value);
    }

    /**
     * 항목 삭제
     * @param {string} key 
     */
    function removeItem(key) {
        // 메모리 캐시에서 삭제
        delete memoryCache[key];
        
        // localStorage에서도 삭제
        try {
            localStorage.removeItem(key);
        } catch (e) {
            // 무시
        }
        
        // IndexedDB에서 비동기 삭제
        scheduleWrite(key, null);
    }

    /**
     * 모든 st_phone_ 키 가져오기
     * @returns {string[]}
     */
    function getAllKeys() {
        const keys = new Set();
        
        // 메모리 캐시에서
        Object.keys(memoryCache).forEach(key => {
            if (key.startsWith('st_phone_')) {
                keys.add(key);
            }
        });
        
        // localStorage에서도 (마이그레이션 전일 수 있음)
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && key.startsWith('st_phone_')) {
                    keys.add(key);
                }
            }
        } catch (e) {
            // 무시
        }
        
        return Array.from(keys);
    }

    /**
     * 모든 st_phone_ 데이터 삭제
     */
    function clearAll() {
        const keys = getAllKeys();
        keys.forEach(key => {
            removeItem(key);
        });
        log(`${keys.length}개 항목 삭제됨`);
    }

    /**
     * 스토리지 초기화 (앱 시작시 호출)
     */
    async function init() {
        if (isInitialized) return;
        
        try {
            await initDB();
            await loadAllToCache();
            await migrateFromLocalStorage();
            isInitialized = true;
            log('스토리지 초기화 완료');
        } catch (e) {
            error('스토리지 초기화 실패:', e);
            // localStorage 폴백 모드로 계속 작동
            isInitialized = true;
        }
    }

    /**
     * 강제로 모든 대기 중인 쓰기 수행
     */
    function flush() {
        if (writeDebounceTimer) {
            clearTimeout(writeDebounceTimer);
            writeDebounceTimer = null;
        }
        flushPendingWrites();
    }

    /**
     * 비동기 getItem (직접 IndexedDB 접근)
     */
    async function getItemAsync(key) {
        try {
            await initDB();
            const value = await getItemFromDB(key);
            if (value !== null) {
                memoryCache[key] = value;
            }
            return value;
        } catch (e) {
            // 폴백
            return getItem(key);
        }
    }

    /**
     * 비동기 setItem (직접 IndexedDB 저장)
     */
    async function setItemAsync(key, value) {
        memoryCache[key] = value;
        try {
            await initDB();
            await setItemToDB(key, value);
        } catch (e) {
            error('비동기 저장 실패:', e);
        }
        // localStorage에도 저장 (폴백)
        try {
            localStorage.setItem(key, value);
        } catch (e) {
            // 무시
        }
    }

    /**
     * 저장소 통계 정보
     */
    function getStats() {
        return {
            cacheSize: Object.keys(memoryCache).length,
            pendingWrites: pendingWrites.size,
            isInitialized
        };
    }

    // 페이지 언로드 시 대기 중인 쓰기 처리
    window.addEventListener('beforeunload', () => {
        flush();
    });

    // visibilitychange 이벤트로 탭 비활성화시 저장
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            flush();
        }
    });

    return {
        // 동기 API (localStorage 호환)
        getItem,
        setItem,
        removeItem,
        getAllKeys,
        clearAll,
        
        // 비동기 API
        getItemAsync,
        setItemAsync,
        
        // 유틸리티
        init,
        flush,
        getStats
    };
})();
