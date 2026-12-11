# IRIS: Integrated Red List Inference from Specimens

IRIS is a desktop app that drafts an IUCN Red List assessment (Taxonomy, Geographic Range, Habitat, Ecology, Use and Trade, Threats and Conservation Actions) from images of herbarium specimens and of printed text such as textbook pages.

## Overview

IRIS supports the Red List assessment workflow:

1. **Add** images for a species from your computer, or collect specimen images from GBIF.
2. **Transcribe** the images. Herbarium labels are read by Gemini with the VoucherVision prompts (see https://github.com/Gene-Weaver/VoucherVision). Printed text is read by Tesseract OCR on your computer.
3. **Summarize** the records into a structured draft Red List assessment with Gemini.
4. **Browse** the assessment section by section, with a map of collection localities and links to the source images.

Each species is one of two kinds. You choose the kind under **Image type** when you create the species.

| Image type | What reads the images | What it needs |
|---|---|---|
| Herbarium specimen (Gemini) | Gemini reads each label into specimen fields (locality, coordinates, dates and more), using the VoucherVision prompts. | A Gemini API key and an internet connection. |
| Textbook / document (Tesseract, on this computer) | Tesseract OCR reads the plain printed text. English only. | No key and no network. |

Summaries always use Gemini, so they need the key for both kinds.

## Features

- Firebase sign-in. Each account has its own species list, GBIF library entries and saved searches.
- Label transcription from herbarium sheet images with Gemini and the VoucherVision prompts.
- OCR of printed English text with Tesseract (tesseract.js 7.0.0), on your computer, with no key and no network.
- Images in JPEG, PNG, WebP, TIFF, BMP, HEIC/HEIF and JPEG 2000. Sideways JPEG photos are turned upright before they are read.
- Structured draft assessments across all 6 IUCN Red List sections.
- Assessments in 10 languages (English, Spanish, French, Arabic, Portuguese, German, Italian, Chinese, Dutch, Russian).
- Optional inferred IUCN habitat categories, each marked "Inferred:".
- Interactive specimen map with collection date color coding and GPS confidence indicators.
- Source image links in the summary, with a hover preview and a zoomable viewer.
- GBIF tab for browsing gbif.org, bookmarking searches, downloading specimen images into a library and making species projects from them.
- References tab listing every GBIF source with its citation, with export as text, RIS or CSV.
- Light and dark themes.
- Local SQLite database (sql.js).

## Requirements

- [Node.js LTS](https://nodejs.org/) (v24.12 or higher, required by the Firebase SDK) to run IRIS from source.
- On a Mac, macOS 13 (Ventura) or later. On Windows, Windows 10 or later. IRIS runs on Electron 45, which does not support older versions.
- A [Gemini API key](https://aistudio.google.com/) for herbarium specimen species and for summaries. Textbook / document species are read without a key.
- Firebase web app settings for the IRIS project (ask the Firebase project admin) and an internet connection for sign-in.

No Python is required. Transcription and summaries call Gemini directly from the app, and Tesseract OCR runs inside the app.

## Installation

```bash
git clone https://github.com/nybgvh/IRIS-Electron-Main.git
cd IRIS-Electron-Main
npm install
npm start
```

After the first install, `npm start` is all you need to start IRIS again.

## Firebase authentication

IRIS uses Firebase Authentication for account registration, sign-in, and password
reset. Email verification is required before accessing the app.

Copy `.env.example` to `.env` in the repo root and fill in the Firebase web app settings.
IRIS reads `.env` at startup, so restart the app after changing it.

## First-time setup

1. Launch the app and register an account, open the verification link emailed to you, then click **I've verified my email**.
2. Click the gear icon (Settings) at the top of the sidebar and enter:
   - **Output Root Folder**: the folder where IRIS stores species data (for example `C:\Users\you\Documents\IRIS\output`). The folder button next to the field opens a folder picker.
   - **Gemini API Key**: get one at [aistudio.google.com](https://aistudio.google.com).
3. Click **Save**.

`gemini-3.1-pro-preview` requires billing to be enabled on the Google account that owns the key.

### Upgrading from the local username/password login

Each Firebase account starts with its own empty species list. IRIS cannot add species folders created under the earlier local login, or by another account, to it; the folders themselves stay on disk. While such a folder is in the output folder, IRIS will not create a species with the same name. To use that name, move the folder out of the output folder first, then create the species again from its images; they are transcribed again.

GBIF References and saved searches from the earlier login are not carried over either. The GBIF images it downloaded stay in the output root's `_gbif` folder.

## Adding a new species

1. Click **New species** in the sidebar.
2. Enter the species name. Spaces become underscores in the folder name.
3. Under **Image type**, choose **Herbarium specimen (Gemini)** (the default) or **Textbook / document (Tesseract, on this computer)**.
4. Click **Click to select images** and pick one or more images.
5. Click **Create & process**. IRIS copies the images into the new species folder and starts transcription. A panel shows the progress.
6. When it is done, click **Summarize now** and select a language.
7. The draft assessment appears with an interactive map.

IRIS copies your images. The original files stay where they are.

A species name cannot contain `/ \ : * ? " < > |`, start with `.` or `_`, or end with a dot or a space. A name that matches an existing species or folder in the output folder, in any letter case, is refused.

To add images later, open the species and click **Add Images to Project**. IRIS transcribes the images that have no result yet, with the species' own image type. An image whose name already has a result in the species is not copied again.

## Herbarium specimens and textbook pages

**Herbarium specimen (Gemini)** is for herbarium sheets. Each image is sent to Gemini twice: once to read the label, and once to fill in the specimen fields. This uses the VoucherVision prompts and your Gemini API key.

**Textbook / document (Tesseract, on this computer)** is for pages of printed text, such as textbook pages. Tesseract OCR reads the text on your computer, one image at a time. It reads English only and needs no key and no network. The text is stored as it is read, without specimen fields, so these records add no points to the map. When you summarize, Gemini is told that this text comes from printed literature, not from specimen labels.

The line under the species name on the species page shows its image type.

### Changing the image type or trying again

While a species has no summary and some of its images have no result yet, its page shows how many and offers two buttons:

- **Transcribe labels (Gemini)**
- **Transcribe text (OCR, offline)**

The button for the species' current image type is highlighted. The one you click becomes the species' image type, and **Add Images to Project** uses it from then on.

If OCR found no text in some images (a blank page, the back of a sheet), the page says so and offers **Transcribe labels (Gemini)** for them, because Gemini may still read them. When only such images are left, that button does not change the species' image type. OCR skips these images on later runs. If you add a JPEG, PNG or WebP image with the same file name again, OCR reads the new copy. A TIFF, BMP, HEIC/HEIF or JPEG 2000 image is read from its `.jpg` copy in `pics/`. Delete that copy first, so the new file is converted again.

## Images

You can pick JPEG (`.jpg`, `.jpeg`, `.jfif`), PNG, WebP, TIFF (`.tif`, `.tiff`), BMP, HEIC/HEIF and JPEG 2000 (`.jp2`) images. IRIS copies them into the species' `pics/` folder.

When transcription runs, each TIFF, BMP, HEIC/HEIF and JPEG 2000 image gets a `.jpg` copy in `pics/`. The original is kept. The copy is at most about 16 megapixels. Transcription reads the copy, and IRIS shows the copy where it cannot display the original. For a TIFF with several pages, the largest page is used. A copy that is already in `pics/` is not made again. If you add a new version of the original with the same name, delete its copy first.

Phone cameras often store a photo sideways and record which way is up in the JPEG's EXIF orientation tag. Before IRIS reads a JPEG photo, it turns the photo upright from that tag. The file in `pics/` is not changed.

Running transcription again skips images that already have a result.

## When transcription fails or finds nothing

What happens depends on how the run started:

- **New species**: If the run finishes and not one image could be transcribed (or OCR found no text in any of them), IRIS removes the new species again, with its folder. If the run cannot start, or none of the images can be prepared (no Gemini API key is set, Tesseract cannot start, or no file could be converted), the species and its images stay, and its page offers the buttons described above.
- **Add Images to Project**: The species, its images and its earlier records are kept. Images without a result stay in `pics/`. The next run tries them again, except images in which OCR found no text (see above).
- **The buttons on the species page, and GBIF species projects**: The species and its images are always kept. Open the species to try again.

## Importing from GBIF

The **GBIF** tab shows gbif.org inside IRIS. Use the back, forward, reload and home buttons, or the address bar: type a GBIF occurrence number to open it, a full web address that starts with `https://` (paste it from your browser) to load it, or any other text to search GBIF. The home button opens a gallery of preserved specimens that have images.

Set an output folder first. The GBIF library belongs to the output folder and to your account.

Specimen images are hosted by the institutions that publish them, and many of their websites block automated downloads. IRIS therefore downloads each image through the GBIF tab's own browser session.

### Adding images to the library

1. To add one specimen, open it (click an image in the gallery) and click **Add to Library**. The button then reads **Add GBIF \<id\> to Library**.
2. To add many, open a search or gallery page and click **Import…**. IRIS finds the records of the search that have an image, up to 500 per import. Choose **Download all** or **Download subset** (a random subset of the size you enter). Images already in the library are skipped, not downloaded again. Up to 16 images download at once. **Cancel** stops the import.
3. To save a search, click **Bookmark this Search**. The ▾ button next to it lists your saved searches.

The library is the `_gbif` folder in the output folder. Each image is saved as `GBIF_<occurrence id>`, with the extension of its real file type:

- IRIS checks the bytes of every download. JPEG, PNG, GIF, WebP and TIFF images are kept. Anything else, such as an error page from a website that blocked the download, is rejected, and nothing is saved. Downloads over 60 MB are rejected too.
- A TIFF is stored as a JPEG of at most about 16 megapixels.
- GIF images stay in the library and in References, but they cannot be transcribed, so they never appear in the selection.

### The selection

Below the browser, the **Selection** tray lists the library images of this output folder that are not yet in a species project. New downloads appear there.

- The **×** on a thumbnail removes that image from the selection.
- **Clear** removes all images from the selection, after you confirm.
- Removed images stay in the library and in References. **Add to selection** in References puts an image back, and so does adding it to the library again.
- The selection is stored in the database, so it is the same after you restart IRIS.

### Creating a species project

1. Click **Create species project…**.
2. Check the species name. IRIS suggests the most common genus and species among the selected images.
3. Click **Create & transcribe**.

IRIS then:

- creates the species and copies every selected image into its `pics/` folder as `GBIF_<occurrence id>` with its real extension (a TIFF becomes a JPEG). The library files are copied, never moved.
- takes those images out of the selection and shows the species on them in References.
- writes `vv_run/gbif_sources.json` in the species folder. For each image it records the GBIF id, occurrence URL, image URL, scientific name, catalog number, country and citation.
- opens the species and starts transcription with Gemini. A GBIF species project is a herbarium specimen species.

If transcription fails or cannot start, the species and its images are kept, and the species page offers to transcribe them again. Images that cannot be used (a missing file, a file that is not an image, a GIF) are left out, and IRIS says why. If none of the images can be used, nothing is created. A name that is already in use is refused; choose another one.

### The References tab

The **References** tab lists every GBIF library entry of the output folder, with its thumbnail, GBIF ID, scientific name, country, occurrence link, citation and import date.

- An **In: \<species\>** chip names each species project that uses the image.
- **Copy citation** copies the citation. **View image** opens the image.
- **Add to selection** appears on an image you removed from the selection that is not in a species project. It puts the image back in the selection.
- **Remove**: If no species uses the image, Remove deletes the entry and its downloaded image from `_gbif`. The image stays when another library entry, such as another account's, uses the same file. If a species uses the image, Remove deletes only the library image. The entry and its citation stay in References, and the copy in the species folder is not touched.
- **Export** saves all citations as plain text (`.txt`). The ▾ button next to it also offers a reference manager file (`.ris`) and a full table with all fields (`.csv`).

## Summaries and habitat inference

Click **Summarize** on a species page (or **Summarize now** after transcription), select a language, and click **Summarize**. Gemini reads all of the species' records and writes the six sections, citing the source image of what it reports. The summary is saved in the species folder as `red_list_summary_rd.json`, with a plain-text copy in `red_list_summary_rd.txt`.

Habitat inference is set in Settings, under **Advanced**, **Red List summaries**: **Infer IUCN habitat categories**. It is on by default. When it is on, Gemini proposes the most likely IUCN Habitat Classification Scheme categories, even when no label states a habitat. It bases them on the locality, country, coordinates, elevation, growth form, associated vegetation and habitat notes in the records. Each proposed category starts with **Inferred:** (always in English, whatever the summary language), followed by its evidence and a confidence of high, medium or low. Facts stated on labels are not marked. Turn the option off to keep every section to what the records state. A change applies to the next summary you make.

## Browsing assessments

- Click any species in the sidebar to view its assessment. Type in **Filter species…** to find one.
- Click map markers to see specimen details. The marker color shows the collection decade. A large dot means the coordinates were on the label; a small dot means they were inferred.
- Each source image cited in the summary shows a photo icon and its name. Hover over it for a preview, or click it to open the full image. In the viewer, scroll to zoom and drag to pan.

## Deleting a species

Click the delete (trash) button next to a species in the sidebar, then click **Delete permanently**.

- IRIS deletes the species folder and everything in it (images, transcription files, the summary and `vv_run/`). It also removes the species from the database, with its image type.
- The GBIF library and References stay. Library images the species used return to the selection in the GBIF tab, if their library file is still there.
- If another program is using the species' files, nothing is deleted. Close that program and try again.
- If some files could not be removed, IRIS says so and shows the path of the folder that is left. Its name starts with a dot, so Finder hides it. Paste the path into Finder's Go > Go to Folder (Cmd+Shift+G) or File Explorer's address bar, and delete the folder yourself.

## Advanced settings

Settings, **Advanced** (collapsed by default) holds:

- **Transcription**, for herbarium specimen species: the parsing model, the OCR model(s), the OCR and parsing thinking levels, the prompt, how many Gemini calls and image preparations run at once, the request timeout and the number of retries.
- **Red List summaries**: the model, the timeout and **Infer IUCN habitat categories**.

Both steps default to `gemini-3.1-pro-preview`. Tesseract OCR has no settings.

Transcription runs VoucherVision's OCR and parsing prompts directly against Gemini; see [vouchervision-emulator/](vouchervision-emulator/). Smoke-test it on one image with:

```bash
npm run smoke:vv -- path/to/image.jpg
```

A few options are only in `settings.json`: the `vouchervision.backend` switch (`"remote"` sends the image files, as they are, to the hosted VoucherVisionGO server and needs an `authToken`), the API base URLs, and VoucherVision's `ocrOnly` and `notebookMode` options. These two are Gemini options, not the Tesseract OCR image type.

## Building installers

```bash
npm run dist:mac   # .dmg (x64 + arm64)
npm run dist:win   # NSIS installer (x64)
```

Icons are read from `assets/icon.icns` and `assets/icon.ico`. These files are not in the repository.

Installers do not bundle `.env` yet, so a packaged build reports "Firebase is not configured" at sign-in until there is a way to deliver the Firebase settings to packaged builds.

## Data storage

Account sign-in is handled by Firebase Authentication, and Firebase account passwords are never stored locally. If this machine used the earlier local username/password login, `redlist.db` still holds those old accounts' bcrypt password hashes in the `users` table. All other data is stored locally on your machine:

- **Database:** `%AppData%\iris-iucn\redlist.db` (Windows) or `~/Library/Application Support/iris-iucn/redlist.db` (Mac). It holds each account's species list, records, summaries and image types, and its GBIF library entries, citations, saved searches and selection.
- **Settings:** `settings.json`, in the same folder as the database. It holds the output root folder, the Gemini API key (as plain text), the Advanced options, and the folders where the image picker and the folder picker were last used, so they open there again.
- **GBIF tab browser data** (cookies and cache) is kept in the same folder.
- **Species data:** in your output root folder. Each species folder holds:
  - `pics/`: the images, plus the `.jpg` copies of TIFF, BMP, HEIC/HEIF and JPEG 2000 files.
  - one `.json` per transcribed image, named after the image: the specimen fields from Gemini, or the text read by OCR.
  - `red_list_summary_rd.json` and a plain-text `red_list_summary_rd.txt`: the summary.
  - `vv_run/gbif_sources.json` (GBIF species projects): where each image came from.
  - `vv_run/ocr_no_text.json` (textbook / document species): the images in which OCR found no text.
  - `_debug_response.txt`, only when Gemini's reply for a summary could not be read.
- **GBIF library:** the `_gbif` folder in the output root folder holds the downloaded GBIF images.
