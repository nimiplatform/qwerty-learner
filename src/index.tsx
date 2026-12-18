import Loading from './components/Loading'
import './index.css'
import { NimiRuntimeBridge } from './nimi/NimiRuntimeBridge'
import { NimiTutorDrawer } from './nimi/NimiTutorDrawer'
import { isNimiRuntimeBuild } from './nimi/runtime'
import { ErrorBook } from './pages/ErrorBook'
import { FriendLinks } from './pages/FriendLinks'
import MobilePage from './pages/Mobile'
import TypingPage from './pages/Typing'
import { isOpenDarkModeAtom } from '@/store'
import 'animate.css'
import { useAtomValue } from 'jotai'
import mixpanel from 'mixpanel-browser'
import React, { Suspense, lazy, useEffect, useState } from 'react'
import 'react-app-polyfill/stable'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, HashRouter, Navigate, Route, Routes } from 'react-router-dom'

const AnalysisPage = lazy(() => import('./pages/Analysis'))
const GalleryPage = lazy(() => import('./pages/Gallery-N'))

if (!isNimiRuntimeBuild()) {
  if (import.meta.env.PROD) {
    mixpanel.init('bdc492847e9340eeebd53cc35f321691')
  } else {
    mixpanel.init('5474177127e4767124c123b2d7846e2a', { debug: true })
  }
}

function AppRoutes({ isMobile }: { isMobile: boolean }) {
  return (
    <>
      <NimiRuntimeBridge />
      <Suspense fallback={<Loading />}>
        <Routes>
          {isMobile ? (
            <Route path="/*" element={<Navigate to="/mobile" replace />} />
          ) : (
            <>
              <Route index element={<TypingPage />} />
              <Route path="/gallery" element={<GalleryPage />} />
              <Route path="/analysis" element={<AnalysisPage />} />
              <Route path="/error-book" element={<ErrorBook />} />
              <Route path="/friend-links" element={<FriendLinks />} />
              <Route path="/*" element={<Navigate to="/" replace />} />
            </>
          )}
          <Route path="/mobile" element={isMobile ? <MobilePage /> : <Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      <NimiTutorDrawer />
    </>
  )
}

function Root() {
  const darkMode = useAtomValue(isOpenDarkModeAtom)
  useEffect(() => {
    darkMode ? document.documentElement.classList.add('dark') : document.documentElement.classList.remove('dark')
  }, [darkMode])

  const [isMobile, setIsMobile] = useState(window.innerWidth <= 600)

  useEffect(() => {
    const handleResize = () => {
      // Routes already switch on this flag. Reloading here drops the
      // current practice and, on GitHub Pages, leaves the basename.
      setIsMobile(window.innerWidth <= 600)
    }

    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  const useHashRouter = isNimiRuntimeBuild()

  return (
    <React.StrictMode>
      {useHashRouter ? (
        <HashRouter>
          <AppRoutes isMobile={isMobile} />
        </HashRouter>
      ) : (
        <BrowserRouter basename={REACT_APP_DEPLOY_ENV === 'pages' ? '/qwerty-learner' : ''}>
          <AppRoutes isMobile={isMobile} />
        </BrowserRouter>
      )}
    </React.StrictMode>
  )
}

const container = document.getElementById('root')

container && createRoot(container).render(<Root />)
