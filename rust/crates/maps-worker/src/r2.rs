//! `PMTiles` ranges from R2 and from an upstream HTTP archive.

use maps_core::pmtiles::{Error, Range, RangeSource};
use worker::{Bucket, Conditional, Range as R2Range};

/// A `PMTiles` source over an R2 binding: every read is an R2 range read.
pub struct R2Source {
    pub bucket: Bucket,
    pub key: String,
}

impl RangeSource for R2Source {
    fn key(&self) -> &str {
        &self.key
    }

    async fn read(&self, offset: u64, length: u64, etag: Option<&str>) -> Result<Range, Error> {
        let mut get = self
            .bucket
            .get(self.key.clone())
            .range(R2Range::OffsetWithLength { offset, length });
        if let Some(e) = etag {
            get = get.only_if(Conditional {
                etag_matches: Some(e.to_string()),
                etag_does_not_match: None,
                uploaded_before: None,
                uploaded_after: None,
            });
        }
        let object = get
            .execute()
            .await
            .map_err(|e| Error::Source(e.to_string()))?;
        let Some(object) = object else {
            return Err(Error::Missing(self.key.clone()));
        };
        // R2 answers a failed precondition with metadata and no body: the
        // archive was replaced between two reads.
        let Some(body) = object.body() else {
            return Err(Error::EtagMismatch);
        };
        let data = body
            .bytes()
            .await
            .map_err(|e| Error::Source(e.to_string()))?;
        Ok(Range {
            data,
            etag: Some(object.etag()),
        })
    }
}

/// A `PMTiles` source over HTTP range requests (the planet build, only when
/// `FALLBACK_MODE=upstream`).
pub struct HttpSource {
    pub url: String,
    pub timeout_ms: f64,
}

impl RangeSource for HttpSource {
    fn key(&self) -> &str {
        &self.url
    }

    async fn read(&self, offset: u64, length: u64, etag: Option<&str>) -> Result<Range, Error> {
        use worker::{AbortController, Fetch, Headers, Method, Request, RequestInit};
        let src = |e: worker::Error| Error::Source(e.to_string());
        let headers = Headers::new();
        headers
            .set(
                "Range",
                &format!("bytes={offset}-{}", offset + length.max(1) - 1),
            )
            .map_err(src)?;
        let controller = AbortController::default();
        let signal = controller.signal();
        let mut init = RequestInit::new();
        init.with_method(Method::Get).with_headers(headers);
        let request = Request::new_with_init(&self.url, &init).map_err(src)?;
        let ms = self.timeout_ms;
        wasm_bindgen_futures::spawn_local(async move {
            worker::Delay::from(std::time::Duration::from_millis(ms as u64)).await;
            controller.abort();
        });
        let mut response = Fetch::Request(request)
            .send_with_signal(&signal)
            .await
            .map_err(src)?;
        let status = response.status_code();
        if !(status == 206 || (status == 200 && offset == 0)) {
            return Err(Error::Source(format!("upstream answered {status}")));
        }
        let new_etag = response
            .headers()
            .get("ETag")
            .ok()
            .flatten()
            .filter(|e| !e.starts_with("W/"));
        if let (Some(want), Some(got)) = (etag, new_etag.as_deref())
            && want != got
        {
            return Err(Error::EtagMismatch);
        }
        let mut data = response.bytes().await.map_err(src)?;
        let length = usize::try_from(length).unwrap_or(usize::MAX);
        data.truncate(length);
        Ok(Range {
            data,
            etag: new_etag,
        })
    }
}
