use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;

const DPAPI_PREFIX: &str = "dpapi_v1:";

#[cfg(windows)]
mod win_dpapi {
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    pub fn protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let mut input = plaintext.to_vec();
        let in_blob = DataBlob {
            cb_data: input.len() as u32,
            pb_data: input.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err("Windows DPAPI CryptProtectData failed".to_string());
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let result = slice.to_vec();
        unsafe {
            LocalFree(out_blob.pb_data as *mut c_void);
        }
        Ok(result)
    }

    pub fn unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        let mut input = ciphertext.to_vec();
        let in_blob = DataBlob {
            cb_data: input.len() as u32,
            pb_data: input.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err("Windows DPAPI CryptUnprotectData failed".to_string());
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let result = slice.to_vec();
        unsafe {
            LocalFree(out_blob.pb_data as *mut c_void);
        }
        Ok(result)
    }
}

/// Encrypts `HOST_SECRET` using Windows DPAPI (`CryptProtectData`) for CurrentUser scope.
/// Never stores plaintext secrets on disk.
pub fn protect_secret(plaintext: &str) -> Result<String, String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    #[cfg(windows)]
    {
        let cipher = win_dpapi::protect(plaintext.as_bytes())?;
        Ok(format!("{DPAPI_PREFIX}{}", B64.encode(cipher)))
    }
    #[cfg(not(windows))]
    {
        Ok(format!("nonwin_b64:{}", B64.encode(plaintext.as_bytes())))
    }
}

/// Decrypts a DPAPI-protected `HOST_SECRET` back into memory.
pub fn unprotect_secret(encoded: &str) -> Result<String, String> {
    let trimmed = encoded.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    #[cfg(windows)]
    {
        let b64 = trimmed
            .strip_prefix(DPAPI_PREFIX)
            .ok_or_else(|| "Unsupported secret encoding prefix (expected dpapi_v1:)".to_string())?;
        let cipher = B64
            .decode(b64)
            .map_err(|e| format!("Invalid DPAPI base64 payload: {e}"))?;
        let plain = win_dpapi::unprotect(&cipher)?;
        String::from_utf8(plain).map_err(|e| format!("Decrypted secret is not UTF-8: {e}"))
    }
    #[cfg(not(windows))]
    {
        let b64 = trimmed
            .strip_prefix("nonwin_b64:")
            .ok_or_else(|| "Unsupported secret encoding prefix".to_string())?;
        let plain = B64.decode(b64).map_err(|e| format!("Invalid base64: {e}"))?;
        String::from_utf8(plain).map_err(|e| format!("Invalid UTF-8: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_encrypts_and_never_contains_plaintext() {
        let secret = "g2g_host_secret_super_sensitive_9f8e7d6c5b4a3210";
        let protected = protect_secret(secret).expect("DPAPI protect should succeed");
        assert!(protected.starts_with(DPAPI_PREFIX));
        assert!(!protected.contains(secret));
        let recovered = unprotect_secret(&protected).expect("DPAPI unprotect should succeed");
        assert_eq!(recovered, secret);
    }
}
